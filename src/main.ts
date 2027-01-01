import { FastMCP } from "fastmcp";
import { join } from "path";
import { createHash } from "crypto";
import { watch, readFileSync, statSync } from "fs";
import { stat } from "fs/promises";
import { setGlobalLogFunction, LEVEL_INFO } from "octagonal-wheels/common/logger";
import { mountPasswordAuth, safeEqual } from "./auth.js";
import { BearerGuard } from "./bearer-guard.js";
import { gateSessionRoutes, type Authorize } from "./request-gate.js";
import { SearchIndex } from "./search.js";
import { applyIndexChange } from "./index-sync.js";
import { buildAllowedHosts, isHostAllowed, isOriginAllowed } from "./host-guard.js";
import { readOnlyVault } from "./vault-readonly.js";
import { privateNotesVault, parsePrivateProperty, isPrivateContent } from "./vault-private.js";
import { backupVault, parseBackupDays, pruneBackups } from "./vault-backup.js";
import { registerConflictTools, DEFAULT_CONFLICT_LOG_NOTE, DEFAULT_CONFLICT_REVIEW_NOTE } from "./conflict-tools.js";
import { registerTools } from "./tools.js";
import { parseWriteFolders } from "./write-scope.js";
import { redactCredentials, describeError, describeLogMessage } from "./redact.js";

// Suppress livesync-commonlib logs that expose vault file paths in production.
// Set LOG_LEVEL=debug to see all library logs during development.
const debugLogging = process.env.LOG_LEVEL === "debug";
setGlobalLogFunction((message, level = LEVEL_INFO) => {
    if (level < LEVEL_INFO) return;
    if (!debugLogging && typeof message === "string") {
        if (/^(GET|PUT|DELETE|WATCH|FOLLOW|Sensible merge|Object merge):/.test(message)) return;
        if (message.includes("replicator") || message.includes("Replicator") || message.includes("ReplicatorService")) return;
    }
    // The library also logs raw Error objects and other values, not only strings.
    console.log(describeLogMessage(message, debugLogging));
});

// --- Configuration from environment ---
const VAULT_PATH = process.env.VAULT_PATH; // Local mode: path to vault directory
const COUCHDB_URL = process.env.COUCHDB_URL;
const COUCHDB_USER = process.env.COUCHDB_USER ?? "admin";
const COUCHDB_PASSWORD = process.env.COUCHDB_PASSWORD;
const COUCHDB_DATABASE = process.env.COUCHDB_DATABASE ?? "obsidian";
const COUCHDB_PASSPHRASE = process.env.COUCHDB_PASSPHRASE || undefined;
const COUCHDB_OBFUSCATE_PROPERTIES = process.env.COUCHDB_OBFUSCATE_PROPERTIES === "true";
const VAULT_NAME = process.env.VAULT_NAME ?? "MyVault";
const PORT = parseInt(process.env.PORT ?? "8787");
const BASE_URL = process.env.BASE_URL ?? `http://localhost:${PORT}`;
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;
const READ_ONLY = process.env.READ_ONLY === "true";
const WRITE_FOLDERS = parseWriteFolders(process.env.WRITE_FOLDERS);
const PRIVATE_PROPERTY = parsePrivateProperty(process.env.PRIVATE_PROPERTY);
const BACKUP_DAYS = parseBackupDays(process.env.BACKUP_DAYS);
const CONFLICT_TOOLS = process.env.CONFLICT_TOOLS === "true";
const CONFLICT_LOG_NOTE = process.env.CONFLICT_LOG_NOTE?.trim() || DEFAULT_CONFLICT_LOG_NOTE;
const CONFLICT_REVIEW_NOTE = process.env.CONFLICT_REVIEW_NOTE?.trim() || DEFAULT_CONFLICT_REVIEW_NOTE;

// Extra instructions appended to the MCP `instructions` string.
// File wins if both are set (loud warning); missing file is fatal.
const MCP_INSTRUCTIONS_FILE = process.env.MCP_INSTRUCTIONS_FILE?.trim() || undefined;
const MCP_INSTRUCTIONS_ENV = process.env.MCP_INSTRUCTIONS?.trim() || undefined;
let MCP_EXTRA_INSTRUCTIONS: string | undefined;
const MCP_INSTRUCTIONS_MAX_BYTES = 32 * 1024;
if (MCP_INSTRUCTIONS_FILE) {
    try {
        const size = statSync(MCP_INSTRUCTIONS_FILE).size;
        if (size > MCP_INSTRUCTIONS_MAX_BYTES) {
            throw new Error(`file is ${size} bytes, exceeds ${MCP_INSTRUCTIONS_MAX_BYTES} byte cap`);
        }
        MCP_EXTRA_INSTRUCTIONS = readFileSync(MCP_INSTRUCTIONS_FILE, "utf8").trim() || undefined;
    } catch (err) {
        console.error(`Failed to read MCP_INSTRUCTIONS_FILE (${MCP_INSTRUCTIONS_FILE}): ${(err as Error).message}`);
        process.exit(1);
    }
    if (MCP_INSTRUCTIONS_ENV) {
        console.warn("MCP_INSTRUCTIONS_FILE is set; ignoring MCP_INSTRUCTIONS env var.");
    }
} else if (MCP_INSTRUCTIONS_ENV) {
    MCP_EXTRA_INSTRUCTIONS = MCP_INSTRUCTIONS_ENV;
}

// --- Initialize vault (local or remote) ---
import type { VaultBackend } from "./vault-backend.js";

let vault: VaultBackend;

if (VAULT_PATH) {
    const { LocalVault } = await import("./vault-local.js");
    vault = new LocalVault(VAULT_PATH);
    console.log(`Local mode: ${VAULT_PATH}`);
} else if (COUCHDB_URL) {
    if (!COUCHDB_PASSWORD) {
        console.error("COUCHDB_PASSWORD is required in remote mode.");
        process.exit(1);
    }
    const { Vault } = await import("./vault.js");
    vault = new Vault({
        couchdbUrl: COUCHDB_URL,
        couchdbUser: COUCHDB_USER,
        couchdbPassword: COUCHDB_PASSWORD,
        database: COUCHDB_DATABASE,
        passphrase: COUCHDB_PASSPHRASE,
        obfuscatePaths: COUCHDB_OBFUSCATE_PROPERTIES,
    });
    console.log(`Remote mode: ${redactCredentials(COUCHDB_URL)}`);
} else {
    console.error("Set VAULT_PATH for local mode or COUCHDB_URL for remote mode.");
    process.exit(1);
}

try {
    await vault.init();
} catch (err) {
    console.error(`Failed to open the vault: ${describeError(err, debugLogging)}`);
    process.exit(1);
}
console.log("Vault ready.");

// --- Per-vault data directory ---
const baseDataDir = process.env.DATA_DIR ?? join(process.env.HOME ?? process.env.USERPROFILE ?? "/tmp", ".obsidian-mcp");
const vaultId = createHash("sha256").update(VAULT_NAME).digest("hex").slice(0, 12);
const dataDir = join(baseDataDir, vaultId);

// The unwrapped backend: conflict tools use it to see private conflict pairs (to skip them) and to write their log notes.
const rawVault = vault;

// READ_ONLY also hides the write tools (see registerTools); wrapping the backend
// makes any write that bypasses the tools fail too.
if (READ_ONLY) {
    vault = readOnlyVault(vault);
}

// Backups: copy a note's previous content before every write, delete or move.
// Filesystem mode keeps them in a dot folder inside the vault (exclude it from sync).
const BACKUP_DIR = process.env.BACKUP_DIR?.trim() || (VAULT_PATH ? join(VAULT_PATH, ".mcp-backups") : join(dataDir, "backups"));
if (!READ_ONLY && BACKUP_DAYS > 0) {
    vault = backupVault(vault, BACKUP_DIR);
    const prune = () => pruneBackups(BACKUP_DIR, BACKUP_DAYS).catch((err) => console.error("Backup pruning failed:", err));
    await prune();
    setInterval(prune, 24 * 60 * 60 * 1000).unref();
    console.log(`Backups before every write: ${BACKUP_DIR} (kept ${BACKUP_DAYS} days).`);
}

// Private notes: outermost layer, so a private note is never read, written, listed, indexed or backed up.
if (PRIVATE_PROPERTY) {
    vault = privateNotesVault(vault, PRIVATE_PROPERTY);
    console.log(`Private notes: notes with frontmatter "${PRIVATE_PROPERTY}: true" are hidden from all tools.`);
}

// --- Search index ---
const indexPath = join(dataDir, "search-index.json");
const searchIndex = new SearchIndex(indexPath, COUCHDB_PASSPHRASE);
if (PRIVATE_PROPERTY) searchIndex.excludeContent = (content) => isPrivateContent(content, PRIVATE_PROPERTY);

// Load persisted metadata from disk
await searchIndex.loadFromDisk();
if (debugLogging) {
    console.log(`[debug] Persisted metadata: ${searchIndex.size} notes, since: ${searchIndex.since || "(none)"}`);
}

// Sync metadata in background (server starts immediately)
async function rebuildIndex() {
    const start = performance.now();

    if (COUCHDB_URL && vault.catchUp) {
        const changeCallback = (path: string, content: string | null, mtime?: number) => {
            // content === "" is an empty-but-present note: index it, don't drop it.
            applyIndexChange(searchIndex, path, content, mtime);
        };

        let since = searchIndex.since || "0";
        if (debugLogging) console.log(`[debug] CouchDB catch-up from since: ${since}`);
        let changes = 0;
        const onBatch = async (batchSince: string, processed: number) => {
            searchIndex.since = batchSince;
            await searchIndex.saveToDisk();
            console.log(`  checkpoint: ${processed} changes processed, ${searchIndex.size} notes indexed.`);
        };
        try {
            const countingCallback = (path: string, content: string | null, mtime?: number) => {
                changes++;
                if (debugLogging) console.log(`[debug] Change: ${path} ${content !== null ? "(update)" : "(delete)"}`);
                changeCallback(path, content, mtime);
            };
            const newSince = await vault.catchUp(since, countingCallback, onBatch);
            searchIndex.since = newSince;
        } catch (err) {
            console.warn(`Catch-up failed (${describeError(err, debugLogging)}), rebuilding index from scratch...`);
            searchIndex.clear();
            changes = 0;
            const newSince = await vault.catchUp("0", (path, content, mtime) => {
                changes++;
                changeCallback(path, content, mtime);
            }, onBatch);
            searchIndex.since = newSince;
        }
        if (changes > 0) {
            console.log(`Search index synced: ${changes} changes in ${((performance.now() - start) / 1000).toFixed(1)}s (${searchIndex.size} notes).`);
        } else {
            console.log(`Search index up to date (${searchIndex.size} notes).`);
        }
    } else if (VAULT_PATH) {
        const notesWithMtime = await vault.listNotesWithMtime();
        if (debugLogging) console.log(`[debug] Vault has ${notesWithMtime.length} notes`);
        if (notesWithMtime.length > 0) {
            const vaultPaths = new Set(notesWithMtime.map((n) => n.path));
            for (const p of searchIndex.listPaths()) {
                if (!vaultPaths.has(p)) searchIndex.remove(p);
            }
            console.log(`Building search index (${notesWithMtime.length} notes)...`);
            for (let i = 0; i < notesWithMtime.length; i++) {
                const { path, mtime } = notesWithMtime[i];
                const content = await vault.readNote(path);
                // Index empty notes too (content === ""); readNote returns null only if absent.
                if (content !== null) searchIndex.update(path, content, mtime);
                if (notesWithMtime.length > 100 && (i + 1) % 500 === 0) {
                    console.log(`  indexed ${i + 1}/${notesWithMtime.length}...`);
                }
            }
            console.log(`Search index built: ${searchIndex.size} notes in ${((performance.now() - start) / 1000).toFixed(1)}s`);
        }
    }
    await searchIndex.saveToDisk();
    searchIndex.state = "ready";
}
// Fire and forget — server starts while index builds
rebuildIndex().catch((err) => {
    searchIndex.state = "failed";
    console.error(`Index rebuild failed: ${describeError(err, debugLogging)}`);
});

// --- Watch for external changes ---
let fsWatcher: ReturnType<typeof watch> | null = null;
if (VAULT_PATH) {
    // Local mode: watch filesystem for changes from Obsidian
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    fsWatcher = watch(VAULT_PATH, { recursive: true }, (event, filename) => {
        if (!filename || !filename.endsWith(".md")) return;
        const notePath = filename.replace(/\\/g, "/");
        // Skip dot folders and dot files (.obsidian, .stversions, .trash, .mcp-backups, temp files), like the listing does.
        if (notePath.split("/").some((segment) => segment.startsWith("."))) return;

        // Debounce: coalesce rapid events for the same file (Obsidian fires 2-3 per save)
        if (pending.has(notePath)) clearTimeout(pending.get(notePath)!);
        pending.set(notePath, setTimeout(() => handleFileChange(notePath), 100));
    });

    async function handleFileChange(notePath: string) {
        pending.delete(notePath);
        try {
            const content = await vault.readNote(notePath);
            if (content !== null) {
                const s = await stat(join(VAULT_PATH!, notePath));
                searchIndex.update(notePath, content, s.mtimeMs);
            } else {
                searchIndex.remove(notePath);
            }
        } catch {
            // File deleted or path blocked by safePath
            searchIndex.remove(notePath);
        }
    }
    console.log("Watching vault for external changes.");
} else if (COUCHDB_URL && vault.watchChanges) {
    // Remote mode: watch CouchDB _changes feed for LiveSync updates
    vault.watchChanges((path: string, content: string | null, mtime?: number, seq?: string | number) => {
        if (debugLogging) console.log(`[debug] CouchDB ${content === null ? "delete" : "change"}: ${path}`);
        // content === "" is an empty-but-present note: index it, don't drop it.
        applyIndexChange(searchIndex, path, content, mtime);
        if (seq) searchIndex.since = String(seq);
    });
    console.log("Watching CouchDB for LiveSync changes.");
}

// --- MCP Server ---
const BASE_INSTRUCTIONS = "Access and manage an Obsidian vault. You can read, write, list, full-text search (search_notes), move, and delete markdown notes. Every tool response includes an Obsidian deep link. Always show this link to the user using the format [obsidian://open?vault=...&file=...](obsidian://open?vault=...&file=...) so it is both clickable and visible as a URL.";
const serverOptions: ConstructorParameters<typeof FastMCP>[0] = {
    name: "obsidian-sync-mcp",
    version: process.env.npm_package_version ?? "0.0.0",
    instructions: MCP_EXTRA_INSTRUCTIONS ? `${BASE_INSTRUCTIONS}\n\n${MCP_EXTRA_INSTRUCTIONS}` : BASE_INSTRUCTIONS,
};

// Auth
import type { AuthHandle } from "./auth.js";
let auth: AuthHandle | null = null;
/** Throws the Response to send when the request may not use the MCP transport. */
let authorize: Authorize;
const MCP_ENDPOINT = "/mcp";

if (AUTH_TOKEN) {
    const bearerGuard = new BearerGuard(AUTH_TOKEN);
    authorize = async (req) => {
        const header = req.headers["authorization"];
        // Accept OAuth-issued tokens (for Claude Web/Desktop/Mobile), even
        // while the static token is locked out.
        if (auth?.validateToken(header)) return;
        // Accept static Bearer token (for curl, MCP Inspector, custom agents),
        // with the same lockout as the password page (upstream GHSA-pvcr-c8hh-6qh3).
        // While locked it isn't compared, so a guess learns nothing.
        // RFC 9728: point strict clients (e.g. Gemini) at the resource
        // metadata; Claude probes /.well-known directly but others rely on this.
        const wwwAuthenticate = `Bearer resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource"`;
        const guess = bearerGuard.counts(header, auth?.issuedToken(header) ?? false);
        const retryAfterMs = bearerGuard.retryAfterMs();
        if (retryAfterMs > 0 && guess) {
            // 401, not 429: MCP clients re-authorize on a 401 only.
            const seconds = Math.ceil(retryAfterMs / 1000);
            throw new Response(`Too many failed attempts. Try again in ${seconds} seconds.`, { status: 401, headers: { "Retry-After": String(seconds), "WWW-Authenticate": wwwAuthenticate } });
        }
        const expected = `Bearer ${AUTH_TOKEN}`;
        if (header && safeEqual(header, expected)) return;
        if (guess) bearerGuard.fail();
        throw new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": wwwAuthenticate } });
    };
    console.log("Auth enabled (password-gated OAuth).");
} else {
    // No token: enforce a Host-header allowlist so the "local only" precondition
    // actually holds. Without this, DNS rebinding lets any website the operator
    // visits reach the tool surface (CWE-350) even on a loopback bind, because
    // the browser still sends the attacker's hostname in Host. Defaults to
    // localhost; MCP_ALLOWED_HOSTS extends it for legit LAN/private-network use.
    const allowedHosts = buildAllowedHosts(process.env.MCP_ALLOWED_HOSTS);
    authorize = async (req) => {
        // Host check defeats DNS rebinding; Origin check defeats a direct
        // cross-origin browser fetch to loopback (the transport sends wildcard CORS).
        if (!isHostAllowed(req.headers["host"], allowedHosts)) {
            throw new Response("Forbidden: Host not allowed", { status: 403 });
        }
        if (!isOriginAllowed(req.headers["origin"], allowedHosts)) {
            throw new Response("Forbidden: cross-origin request rejected", { status: 403 });
        }
    };
    console.log(`Auth disabled — accepting only local Host/Origin headers: ${[...allowedHosts].join(", ")}. Set MCP_ALLOWED_HOSTS to add hosts, or MCP_AUTH_TOKEN for authenticated remote access.`);
    const host = process.env.HOST ?? "0.0.0.0";
    if (host === "0.0.0.0") {
        console.warn("WARNING: No authentication and listening on all interfaces. Browser attacks (DNS rebinding and cross-origin fetch) are blocked by the Host/Origin checks, but any non-browser client that can reach this port has full vault access. Set MCP_AUTH_TOKEN, or HOST=127.0.0.1 to bind to loopback only.");
    }
}

serverOptions.authenticate = async (req: import("http").IncomingMessage) => {
    await authorize(req);
    return { authenticated: true };
};
// fastmcp calls authenticate on POST /mcp (after reading the body) and new
// sessions only; request-gate.ts checks the token first on every transport route.
gateSessionRoutes(authorize, MCP_ENDPOINT);

const server = new FastMCP(serverOptions);

if (AUTH_TOKEN) {
    const tokenPath = join(dataDir, "auth-tokens.json");
    auth = mountPasswordAuth(server.getApp(), BASE_URL, AUTH_TOKEN, tokenPath);
    await auth.loadTokens();
}

// --- Tools ---
registerTools(server, vault, searchIndex, VAULT_NAME, READ_ONLY, WRITE_FOLDERS);
if (CONFLICT_TOOLS) {
    if (!VAULT_PATH) {
        console.warn("CONFLICT_TOOLS is only supported in filesystem mode (VAULT_PATH); ignoring.");
    } else {
        registerConflictTools(server, {
            vault,
            rawVault,
            vaultRoot: VAULT_PATH,
            vaultName: VAULT_NAME,
            searchIndex,
            readOnly: READ_ONLY,
            privateProperty: PRIVATE_PROPERTY,
            logNote: CONFLICT_LOG_NOTE,
            reviewNote: CONFLICT_REVIEW_NOTE,
        });
        console.log(`Conflict tools enabled (log: ${CONFLICT_LOG_NOTE}, review: ${CONFLICT_REVIEW_NOTE}).`);
    }
}

// --- Graceful shutdown ---
async function shutdown() {
    console.log("Shutting down...");
    if (fsWatcher) fsWatcher.close();
    await searchIndex.saveToDisk();
    if (auth) await auth.saveTokens();
    await vault.close();
    process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// --- Periodic save (every 5 minutes) ---
setInterval(async () => {
    await searchIndex.saveToDisk();
    if (auth) {
        auth.cleanup();
        await auth.saveTokens();
    }
}, 5 * 60 * 1000).unref();

// --- Start server ---
server.start({
    transportType: "httpStream",
    httpStream: { port: PORT, endpoint: MCP_ENDPOINT, host: process.env.HOST ?? "0.0.0.0" },
});
console.log(`obsidian-sync-mcp v${process.env.npm_package_version ?? "unknown"} listening on port ${PORT}`);

// Prevent unhandled rejections from crashing the server (e.g. decryption failures in watcher)
process.on("unhandledRejection", (err) => {
    console.error(`Unhandled rejection: ${describeError(err, debugLogging)}`);
});
