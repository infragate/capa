import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "fs";
import {
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
	sep,
	win32,
} from "path";
import { getProvider, resolveProviderId } from "./providers";

type PathOps = {
	resolve: (path: string) => string;
	relative: (from: string, to: string) => string;
	isAbsolute: (path: string) => boolean;
	parse: (path: string) => { root: string };
	sep: string;
};

function pathOps(): PathOps {
	return process.platform === "win32"
		? {
				resolve: win32.resolve,
				relative: win32.relative,
				isAbsolute: win32.isAbsolute,
				parse: win32.parse,
				sep: win32.sep,
			}
		: { resolve, relative, isAbsolute, parse, sep };
}

/** `..` or a `../` prefix is traversal; a name like `..cache` is not. */
function isParentRel(rel: string, separator: string): boolean {
	return rel === ".." || rel.startsWith(`..${separator}`);
}

/**
 * Lexical containment check. Also used by the Agent Plugins parser to keep
 * `command` / `cwd` inside the plugin root or data dir.
 */
export function assertInsideProjectRoot(
	projectRoot: string,
	destPath: string,
	ops: PathOps = pathOps(),
): string {
	const root = ops.resolve(projectRoot);
	const dest = ops.resolve(destPath);
	const rootDrive = ops.parse(root).root;
	const destDrive = ops.parse(dest).root;
	if (
		rootDrive &&
		destDrive &&
		rootDrive.toLowerCase() !== destDrive.toLowerCase()
	) {
		throw new Error(
			`Refusing to install outside the project root: ${formatRel(root, dest, ops)}`,
		);
	}
	const rel = ops.relative(root, dest);
	if (ops.isAbsolute(rel) || isParentRel(rel, ops.sep) || rel === "") {
		throw new Error(
			`Refusing to install outside the project root: ${formatRel(root, dest, ops)}`,
		);
	}
	return rel.split(ops.sep).join("/");
}

/**
 * Relative project paths that `capa install` may write (skills, rules, MCP,
 * hooks, subagents, instruction files, plugin manifests).
 */
export function collectProviderInstallRelativePaths(
	providerIds: Iterable<string>,
): string[] {
	const paths = new Set<string>();
	for (const raw of providerIds) {
		const id = resolveProviderId(raw) ?? raw.trim().toLowerCase();
		const p = getProvider(id);
		if (!p) continue;
		if (p.skillsDir) paths.add(p.skillsDir.replace(/\\/g, "/"));
		if (p.instructions?.filename) {
			paths.add(p.instructions.filename.replace(/\\/g, "/"));
		}
		if (p.instructions?.isolatedFilename) {
			paths.add(p.instructions.isolatedFilename.replace(/\\/g, "/"));
		}
		if (p.instructions?.contextConfig) {
			paths.add(p.instructions.contextConfig.configPath.replace(/\\/g, "/"));
		}
		if (p.mcp?.configPath) paths.add(p.mcp.configPath.replace(/\\/g, "/"));
		if (p.mcp?.defaultMcpFallbackPath) {
			paths.add(p.mcp.defaultMcpFallbackPath.replace(/\\/g, "/"));
		}
		if (p.rules?.dir) paths.add(p.rules.dir.replace(/\\/g, "/"));
		if (p.subagents?.dir) paths.add(p.subagents.dir.replace(/\\/g, "/"));
		if (p.hooks?.storage) {
			const storage = p.hooks.storage;
			if (storage.kind === "directory") {
				paths.add(storage.dir.replace(/\\/g, "/"));
			} else if ("configPath" in storage) {
				paths.add(storage.configPath.replace(/\\/g, "/"));
			}
		}
		for (const manifest of p.pluginManifestPaths ?? []) {
			paths.add(manifest.replace(/\\/g, "/"));
		}
	}
	return [...paths];
}

function formatRel(
	projectRoot: string,
	absPath: string,
	ops: PathOps = pathOps(),
): string {
	const root = ops.resolve(projectRoot);
	const rel = ops.relative(root, ops.resolve(absPath));
	return rel.split(ops.sep).join("/") || ".";
}

/** Real path of `p`, or null when it can't be resolved (missing, dangling, race). */
function realOrNull(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

/** True when `child` is `parent` or under it; case-insensitive on Windows. */
export function realInside(child: string, parent: string): boolean {
	const ops = pathOps();
	const a = process.platform === "win32" ? child.toLowerCase() : child;
	const b = process.platform === "win32" ? parent.toLowerCase() : parent;
	const rel = ops.relative(b, a);
	return rel === "" || (!ops.isAbsolute(rel) && !isParentRel(rel, ops.sep));
}

/** Same real location, case-insensitive on Windows. */
export function sameRealPath(a: string, b: string): boolean {
	return realInside(a, b) && realInside(b, a);
}

/**
 * Where a write to `destPath` really lands. Folder links (symlinks and
 * Windows junctions) on the way are followed when they stay inside the
 * project, so agents can share one folder (e.g. `.claude/skills` -> `skills`).
 * Refused: a path outside the project, a link that leaves it or points
 * nowhere, a link to the project root or into `.git`, and a link to a file
 * (capa would rewrite whatever file it points to).
 *
 * The message names only the link and its target, so every writer that hits
 * the same link reports the same text (callers dedupe on it).
 */
export function resolveInstallDest(projectRoot: string, destPath: string): string {
	const root = resolve(projectRoot);
	const dest = resolve(destPath);
	const rel = assertInsideProjectRoot(root, dest);
	const rootReal = realOrNull(root) ?? root;

	const parts = rel.split("/").filter(Boolean);
	let current = root;
	let real = rootReal;
	for (let i = 0; i < parts.length; i++) {
		current = join(current, parts[i]);
		let st;
		try {
			st = lstatSync(current);
		} catch {
			// Not there yet: the rest is created under the last real folder.
			return join(real, ...parts.slice(i));
		}
		if (!st.isSymbolicLink()) {
			real = join(real, parts[i]);
			continue;
		}
		const link = formatRel(root, current);
		const target = realOrNull(current);
		if (target === null) {
			let raw = "";
			try {
				raw = ` (${readlinkSync(current)})`;
			} catch {}
			throw refusal(link, `it is a link that points nowhere${raw}`);
		}
		if (!realInside(target, rootReal)) {
			throw refusal(link, `it is a link to a folder outside this project (${target})`);
		}
		const targetRel = relative(rootReal, target).split(sep).join("/");
		if (targetRel === "") throw refusal(link, "it is a link to the project root");
		if (targetRel.split("/").some((seg) => seg.toLowerCase() === ".git")) {
			throw refusal(link, `it is a link into .git (${targetRel})`);
		}
		let isDir = false;
		try {
			isDir = statSync(current).isDirectory();
		} catch {}
		if (!isDir) {
			throw Object.assign(
				new Error(
					`capa can't write "${link}": it is a link to another file (${targetRel}), and capa won't rewrite the file it points to. ` +
						`Replace the link with a real file, or remove from providers every agent that writes "${link}".`,
				),
				{ code: FILE_LINK },
			);
		}
		real = target;
	}
	return real;
}

const FILE_LINK = "CAPA_FILE_LINK";

function refusal(link: string, why: string): Error {
	return new Error(
		`capa can't install into "${link}": ${why}. ` +
			`Point the link at a folder inside this project, or replace it with a real folder.`,
	);
}

/** Non-throwing counterpart to {@link assertCapaOwnedInstallPath}. */
export function isCapaOwnedInstallPath(
	projectRoot: string,
	destPath: string,
): boolean {
	try {
		resolveInstallDest(projectRoot, destPath);
		return true;
	} catch {
		return false;
	}
}

/** Throw when a write to `destPath` is refused; see {@link resolveInstallDest}. */
export function assertCapaOwnedInstallPath(
	projectRoot: string,
	destPath: string,
): void {
	resolveInstallDest(projectRoot, destPath);
}

/**
 * Every provider install root that can't be written, with why. An install
 * skips these roots and reports each one once, instead of failing per file.
 */
export function blockedInstallRoots(
	projectRoot: string,
	providerIds: Iterable<string>,
): { rel: string; message: string }[] {
	const blocked: { rel: string; message: string }[] = [];
	for (const rel of collectProviderInstallRelativePaths(providerIds)) {
		try {
			resolveInstallDest(projectRoot, join(projectRoot, rel));
		} catch (err) {
			// A linked file (e.g. CLAUDE.md -> AGENTS.md) only matters when capa
			// has something to write there; that writer reports it.
			if ((err as { code?: string }).code === FILE_LINK) continue;
			blocked.push({ rel, message: err instanceof Error ? err.message : String(err) });
		}
	}
	return blocked;
}
