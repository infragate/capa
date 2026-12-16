import { existsSync, lstatSync, realpathSync } from "fs";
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

/** Relative path from the real project root — stable across /var vs /private/var. */
function relativeFromProjectReal(projectRoot: string, absPath: string): string {
	const rootReal = realpathSync(resolve(projectRoot));
	const pathReal = realpathSync(absPath);
	const rel = relative(rootReal, pathReal);
	if (isAbsolute(rel) || isParentRel(rel, sep) || rel === "") {
		throw new Error(
			`Refusing to install outside the project root: ${formatRel(projectRoot, absPath)}`,
		);
	}
	return rel.split(sep).join("/");
}

/**
 * Ensure `destPath` sits under `projectRoot` and no existing path component
 * on the way is a symlink. Symlinks can redirect capa writes outside the
 * logical provider tree (e.g. `.cursor/skills` → `../skills`).
 */
/** Non-throwing counterpart to {@link assertCapaOwnedInstallPath}. */
export function isCapaOwnedInstallPath(
	projectRoot: string,
	destPath: string,
): boolean {
	try {
		assertCapaOwnedInstallPath(projectRoot, destPath);
		return true;
	} catch {
		return false;
	}
}

export function assertCapaOwnedInstallPath(
	projectRoot: string,
	destPath: string,
): void {
	const root = resolve(projectRoot);
	const dest = resolve(destPath);
	const rel = assertInsideProjectRoot(root, dest);

	const parts = rel.split("/").filter(Boolean);
	let current = root;
	for (const part of parts) {
		current = join(current, part);
		if (!existsSync(current)) break;

		let st;
		try {
			st = lstatSync(current);
		} catch {
			break;
		}

		if (st.isSymbolicLink()) {
			let targetHint = "";
			try {
				targetHint = ` (resolves to ${relativeFromProjectReal(root, current)})`;
			} catch {
				// dangling link
			}
			const link = formatRel(root, current);
			throw new Error(
				`Refusing to install through symlink at "${link}"${targetHint}. ` +
					`capa only writes to folders it owns, so it won't put files where the link points. ` +
					`To fix: delete the "${link}" symlink (not what it points to), then run capa install or press Retry; ` +
					`capa then creates a real "${link}" and installs your capabilities there ` +
					`(anything only in the linked folder, and not in the capabilities file, won't be copied). ` +
					`To keep the symlink instead, remove from providers every agent that installs into "${link}".`,
			);
		}

		try {
			const relViaLogical = formatRel(root, current);
			const relViaReal = relativeFromProjectReal(root, current);
			if (relViaLogical !== relViaReal) {
				throw new Error(
					`Refusing to install: "${relViaLogical}" resolves through a symlink to "${relViaReal}". ` +
						`capa can only write to paths it owns directly.`,
				);
			}
		} catch (err: unknown) {
			if (err instanceof Error && err.message.startsWith("Refusing to install")) {
				throw err;
			}
			// realpath failure on race — parent symlink check above is enough.
		}
	}
}

/** Validate every provider install root before a full install run. */
export function validateProviderInstallRoots(
	projectRoot: string,
	providerIds: Iterable<string>,
): void {
	for (const rel of collectProviderInstallRelativePaths(providerIds)) {
		assertCapaOwnedInstallPath(projectRoot, join(projectRoot, rel));
	}
}
