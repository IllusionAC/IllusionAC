/** Profile config loader, repo ranking, logo embedding, GitHub GraphQL/REST, and demo fixtures. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { canonicalRepoKey, DEFAULT_LOGIN, DEFAULT_REPO_LIMIT, RAW_GITHUB_URL } from "./svg-primitives.mjs";

export const DEFAULT_CONFIG_PATH = ".github/profile.json";
export const GRAPHQL_URL = "https://api.github.com/graphql";
export const REST_API_URL = "https://api.github.com";
const USER_AGENT = "illusionac-profile-svg/1.0";
const MAX_LOGO_BYTES = 256 * 1024;
const LOGO_FETCH_TIMEOUT_MS = 10_000;
const LOGO_MIME_BY_EXT = Object.freeze({ ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp" });
const ALLOWED_LOGO_MIMES = new Set(Object.values(LOGO_MIME_BY_EXT));

export const DEFAULT_LOGO_CANDIDATES = Object.freeze([
	".luaudocs/public/logo.svg", "assets/logo.svg", ".github/logo.svg", "docs/public/logo.svg", "logo.svg",
	".luaudocs/public/logo.png", "assets/logo.png", ".github/logo.png", "logo.png",
]);

const REPO_FIELDS = "name nameWithOwner description url stargazerCount forkCount isArchived isFork primaryLanguage { name color } defaultBranchRef { name }";
export const OWNED_REPOS_QUERY = `query($login: String!) { user(login: $login) { repositories(first: 100, privacy: PUBLIC, isFork: false, ownerAffiliations: OWNER, orderBy: { field: STARGAZERS, direction: DESC }) { nodes { ${REPO_FIELDS} } } } }`;
export const SINGLE_REPO_QUERY = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${REPO_FIELDS} } }`;

/** Looks up per-repo override settings by `owner/name` or short repo name. */
export function lookupRepoOverride(repo, configRepos = {}) {
	for (const key of [canonicalRepoKey(repo), String(repo?.name || "").toLowerCase()]) {
		if (key && Object.hasOwn(configRepos, key)) return configRepos[key];
	}
	return null;
}

/** Loads `.github/profile.json` if present and normalizes its fields. */
export function loadProfileConfig(configPath) {
	if (!configPath || !existsSync(configPath)) return { limit: DEFAULT_REPO_LIMIT, include: [], exclude: new Set(), repos: {} };
	const doc = JSON.parse(readFileSync(configPath, "utf-8"));
	const toList = (v) => (Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : []);
	const repos = Object.fromEntries(
		Object.entries(doc?.repos && typeof doc.repos === "object" ? doc.repos : {})
			.filter(([, v]) => v && typeof v === "object")
			.map(([k, v]) => [k.trim().toLowerCase(), v]),
	);
	return {
		limit: Math.max(1, Math.trunc(Number(doc?.limit) || DEFAULT_REPO_LIMIT)),
		include: toList(doc?.include), exclude: new Set(toList(doc?.exclude).map((s) => s.toLowerCase())), repos,
	};
}

/** Deduplicates, filters, sorts descending by stars (then forks, then name), and caps to `limit`. */
export function selectTopRepositories(repos, { limit = DEFAULT_REPO_LIMIT, exclude = new Set(), login = DEFAULT_LOGIN } = {}) {
	const cap = Math.max(0, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_REPO_LIMIT);
	const selfKey = `${login}/${login}`.toLowerCase();
	const seen = new Map();
	for (const repo of repos || []) {
		if (!repo?.name || !repo?.url || repo.isArchived || repo.isFork) continue;
		const key = canonicalRepoKey(repo) || `${login}/${repo.name}`.toLowerCase();
		if (key === selfKey || exclude.has(key) || exclude.has(String(repo.name).trim().toLowerCase()) || seen.has(key)) continue;
		seen.set(key, repo);
	}
	return [...seen.values()].sort((a, b) =>
		(Number(b.stargazerCount) || 0) - (Number(a.stargazerCount) || 0)
		|| (Number(b.forkCount) || 0) - (Number(a.forkCount) || 0)
		|| String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()),
	).slice(0, cap);
}

function isPrivateIpv4(host) {
	const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!m) return false;
	const [a, b, c, d] = m.slice(1).map(Number);
	return a > 255 || b > 255 || c > 255 || d > 255 || a === 0 || a === 10 || a === 127 || a >= 224
		|| (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
		|| (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const isPrivateIpv6 = (host) => !/^[23][0-9a-f]{3}:/i.test(host) || /^2001:(0?:|db8:)|^2002:/i.test(host);

/** Derives a sibling `-dark` path from a light logo path (e.g. `logo.svg` -> `logo-dark.svg`). */
export function deriveDarkLogoPath(lightRef) {
	const s = String(lightRef || "").trim();
	const m = !/-dark\.(svg|png|webp)$/i.test(s) && s.match(/^(.*)\.(svg|png|webp)$/i);
	return m ? `${m[1]}-dark.${m[2]}` : "";
}

/** Resolves a logo reference (repo-relative path, local `./` file, or safe https URL) to a fetchable source. */
export function resolveLogoRef(ref, repo, workDir = process.cwd()) {
	const clean = String(ref || "").trim();
	if (!clean || clean === ".." || clean.startsWith("../")) return null;
	if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) {
		if (!URL.canParse(clean)) return null;
		const { protocol, hostname } = new URL(clean);
		const host = hostname.toLowerCase().replace(/\.+$/, "");
		if (protocol !== "https:" || !host || host === "localhost" || host.endsWith(".localhost")) return null;
		const blocked = host.startsWith("[") && host.endsWith("]") ? isPrivateIpv6(host.slice(1, -1)) : isPrivateIpv4(host);
		return blocked ? null : { kind: "url", value: clean };
	}
	if (clean.startsWith("./")) {
		const rootDir = resolve(workDir);
		const localPath = resolve(rootDir, clean);
		const rel = relative(rootDir, localPath);
		return rel && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(localPath) ? { kind: "file", value: localPath } : null;
	}
	const rel = clean.replace(/^\/+/, "");
	const ownerRepo = String(repo?.nameWithOwner || "").trim();
	const branch = String(repo?.defaultBranchRef?.name || "main").trim();
	const safeSeg = (s) => Boolean(s) && s !== "." && s !== ".." && /^[A-Za-z0-9._-]+$/.test(s);
	const ownerParts = ownerRepo.split("/");
	if (ownerParts.length !== 2 || !ownerParts.every(safeSeg) || !branch.split("/").every(safeSeg) || !rel || rel.split(/[\\/]+/).includes("..")) {
		return null;
	}
	return { kind: "url", value: `${RAW_GITHUB_URL}/${ownerRepo}/${branch}/${rel}` };
}

function mimeTypeFromRef(ref, contentTypeHeader = "") {
	const mediaType = String(contentTypeHeader || "").split(";")[0].trim().toLowerCase();
	if (mediaType && ALLOWED_LOGO_MIMES.has(mediaType)) return mediaType;
	if (mediaType && mediaType !== "application/octet-stream" && mediaType !== "text/plain") return "";
	const ext = extname(String(ref || "").split(/[?#]/)[0]).toLowerCase();
	return Object.hasOwn(LOGO_MIME_BY_EXT, ext) ? LOGO_MIME_BY_EXT[ext] : "";
}

/** Fetches a logo (local file or remote URL) and encodes it as a base64 data URI for inline SVG embedding. */
export async function fetchLogoDataUri(source, { fetchImpl = globalThis.fetch } = {}) {
	if (!source) return "";
	const encode = (mime, buf) =>
		buf && buf.length > 0 && buf.length <= MAX_LOGO_BYTES ? `data:${mime};base64,${buf.toString("base64")}` : "";
	try {
		if (source.kind === "file") {
			const mime = mimeTypeFromRef(source.value);
			const stat = mime ? statSync(source.value) : null;
			return stat?.isFile() && stat.size > 0 && stat.size <= MAX_LOGO_BYTES ? encode(mime, readFileSync(source.value)) : "";
		}
		const res = await fetchImpl(source.value, {
			headers: { "User-Agent": USER_AGENT },
			signal: AbortSignal.timeout(LOGO_FETCH_TIMEOUT_MS),
		});
		const mime = res?.ok ? mimeTypeFromRef(source.value, res.headers?.get?.("content-type")) : "";
		if (!mime) return "";
		const len = Number(res.headers?.get?.("content-length"));
		if (Number.isFinite(len) && len > MAX_LOGO_BYTES) {
			await res.body?.cancel?.();
			return "";
		}
		if (!res.body?.[Symbol.asyncIterator]) return encode(mime, Buffer.from(await res.arrayBuffer()));
		const chunks = [];
		let total = 0;
		for await (const chunk of res.body) {
			total += chunk.byteLength;
			if (total > MAX_LOGO_BYTES) return "";
			chunks.push(chunk);
		}
		return encode(mime, Buffer.concat(chunks, total));
	} catch (err) {
		if (err?.name === "AbortError" || err?.name === "TimeoutError" || err instanceof TypeError || err?.code) return "";
		throw err;
	}
}

/** Resolves and embeds light/dark logo data URIs for a repository (explicit config or convention auto-probe). */
export async function resolveRepoLogos(repo, repoOverride = null, { workDir = process.cwd(), fetchImpl = globalThis.fetch } = {}) {
	const logoCfg = repoOverride?.logo;
	if (logoCfg === false) return { light: "", dark: "" };
	const load = (ref) => (ref ? fetchLogoDataUri(resolveLogoRef(ref, repo, workDir), { fetchImpl }) : Promise.resolve(""));

	const isObjectCfg = Boolean(logoCfg && typeof logoCfg === "object");
	if (isObjectCfg || (typeof logoCfg === "string" && logoCfg.trim())) {
		const lightRef = isObjectCfg ? logoCfg.light : logoCfg;
		const [light, dark] = await Promise.all([load(lightRef), load((isObjectCfg && logoCfg.dark) || deriveDarkLogoPath(lightRef))]);
		if (!light && !dark) process.stderr.write(`Warning: failed to load configured logo for ${repo?.nameWithOwner || repo?.name}\n`);
		return { light: light || dark || "", dark: dark || light || "" };
	}

	const probeResults = await Promise.all(DEFAULT_LOGO_CANDIDATES.map(load));
	const idx = probeResults.findIndex(Boolean);
	return idx === -1
		? { light: "", dark: "" }
		: { light: probeResults[idx], dark: (await load(deriveDarkLogoPath(DEFAULT_LOGO_CANDIDATES[idx]))) || probeResults[idx] };
}

/** Populates `repo.logos = { light, dark }` for all repositories in parallel. */
export const populateRepoLogos = (repos, configRepos = {}, opts = {}) =>
	Promise.all(repos.map(async (repo) => {
		const override = lookupRepoOverride(repo, configRepos);
		return { ...repo, logos: await resolveRepoLogos(repo, override, opts), override };
	}));

/** Resolves a GitHub token from env (`GITHUB_TOKEN`, `GH_TOKEN`) or `gh auth token`. */
export function resolveToken() {
	const envToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
	if (envToken) return envToken;
	try {
		return execFileSync("gh", ["auth", "token"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch (err) {
		if (err?.code === "ENOENT" || err?.code === "ETIMEDOUT" || typeof err?.status === "number" || err?.signal) return "";
		throw err;
	}
}

async function postGraphql(query, variables, token, fetchImpl) {
	const res = await fetchImpl(GRAPHQL_URL, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": USER_AGENT },
		body: JSON.stringify({ query, variables }),
	});
	if (!res.ok) throw new Error(`GitHub GraphQL error: HTTP ${res.status}`);
	const body = await res.json();
	if (Array.isArray(body?.errors) && body.errors.length > 0) {
		throw new Error(`GitHub GraphQL returned errors: ${body.errors.map((e) => e.message).join("; ")}`);
	}
	return body?.data;
}

function normalizeRestRepo(r) {
	if (!r || !r.name) return null;
	return {
		name: r.name,
		nameWithOwner: r.full_name,
		description: r.description || "",
		url: r.html_url,
		stargazerCount: Number(r.stargazers_count) || 0,
		forkCount: Number(r.forks_count) || 0,
		isArchived: Boolean(r.archived),
		isFork: Boolean(r.fork),
		primaryLanguage: r.language ? { name: r.language, color: "" } : null,
		defaultBranchRef: { name: r.default_branch || "main" },
	};
}

async function fetchRestJson(url, fetchImpl) {
	const res = await fetchImpl(url, {
		headers: { Accept: "application/vnd.github+json", "User-Agent": USER_AGENT },
	});
	if (!res.ok) throw new Error(`GitHub REST error: HTTP ${res.status}`);
	return res.json();
}

/** Fetches owned public repos plus configured `include` repos and returns the star-sorted Top N. */
export async function fetchTopRepos(
	login = DEFAULT_LOGIN,
	token = resolveToken(),
	{ config = { limit: DEFAULT_REPO_LIMIT, include: [], exclude: new Set(), repos: {} }, fetchImpl = globalThis.fetch } = {},
) {
	let ownedNodes;
	if (token) {
		ownedNodes = (await postGraphql(OWNED_REPOS_QUERY, { login }, token, fetchImpl))?.user?.repositories?.nodes;
	} else {
		const restList = await fetchRestJson(`${REST_API_URL}/users/${encodeURIComponent(login)}/repos?per_page=100&type=owner`, fetchImpl);
		ownedNodes = Array.isArray(restList) ? restList.map(normalizeRestRepo).filter(Boolean) : null;
	}
	if (!Array.isArray(ownedNodes)) throw new Error(`Unable to read repositories for '${login}'`);

	const ownedKeys = new Set(ownedNodes.map(canonicalRepoKey));
	const extraTargets = new Map();
	for (const raw of [
		...(config.include || []),
		...Object.keys(config.repos || {}).filter((k) => !k.toLowerCase().startsWith(`${login.toLowerCase()}/`)),
	]) {
		const trimmed = String(raw || "").trim();
		const [owner, name, extra] = trimmed.split("/");
		const lower = trimmed.toLowerCase();
		if (owner && name && extra === undefined && !ownedKeys.has(lower) && !extraTargets.has(lower)) {
			extraTargets.set(lower, [owner, name, trimmed]);
		}
	}

	const extraNodes = await Promise.all([...extraTargets.values()].map(async ([owner, name, full]) => {
		try {
			if (token) {
				return (await postGraphql(SINGLE_REPO_QUERY, { owner, name }, token, fetchImpl))?.repository || null;
			}
			const r = await fetchRestJson(`${REST_API_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, fetchImpl);
			return normalizeRestRepo(r);
		} catch (err) {
			process.stderr.write(`Warning: failed to fetch ${full}: ${err.message}\n`);
			return null;
		}
	}));

	return selectTopRepositories([...ownedNodes, ...extraNodes.filter(Boolean)], {
		limit: config.limit, exclude: config.exclude, login,
	});
}

const DEMO_REPOS = [
	["IllusionAC/Illusion-InputActionSystem", "Unified input and keybind library for Roblox's InputActionSystem with Gamepad and Mobile support.", 8, 1, "Luau", "#00A2FF"],
	["IllusionAC/IllusionSignal", "Fast, lightweight linked-list custom event dispatcher in native Luau.", 1, 0, "Luau", "#00A2FF"],
	["IllusionAC/Illusion-ScriptFlowDiscovery", "", 1, 0, "Luau", "#00A2FF"],
	["IllusionAC/Illusion-CountdownSystem", "Clean server-authoritative countdown system with client sync.", 0, 0, "Luau", "#00A2FF"],
	["IllusionAC/Illusion-HealthScript", "Centralized server character health regeneration replacing Roblox's default script.", 0, 0, "Luau", "#00A2FF"],
	["IllusionAC/Illusion-LiteralCount", "Converts numeric strings to English word literals without precision loss.", 0, 0, "Luau", "#00A2FF"],
	["IllusionAC/Illusion-OOPWay", "Idiomatic pattern for strict-typed OOP in Luau without metatable overhead.", 0, 0, "Luau", "#00A2FF"],
	["IllusionAC/Illusion-ScaleManager", "Predictable viewport-width UI text scaling without TextScaled.", 0, 0, "Luau", "#00A2FF"],
];

/** Deterministic offline fixture repositories used by `--demo` and tests. */
export const buildDemoRepos = () => DEMO_REPOS.map(([nameWithOwner, description, stargazerCount, forkCount, name, color, branch = "main"]) => ({
	name: nameWithOwner.split("/")[1], nameWithOwner, description,
	url: `https://github.com/${nameWithOwner}`, stargazerCount, forkCount,
	primaryLanguage: { name, color }, defaultBranchRef: { name: branch },
	isArchived: false, isFork: false,
}));
