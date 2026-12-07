import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { Octokit } from "octokit";
import { z } from "zod";
import { GitHubHandler } from "./github-handler";

type Props = {
	login: string;
	name: string;
	email: string;
	accessToken: string;
};

function encodeBase64Utf8(str: string): string {
	const bytes = new TextEncoder().encode(str);
	let binary = "";
	for (let i = 0; i < bytes.byteLength; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary);
}

function decodeBase64Utf8(base64: string): string {
	const binary = atob(base64.replace(/\s/g, ""));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return new TextDecoder().decode(bytes);
}

export class MyMCP extends McpAgent<Env, Record<string, never>, Props> {
	server = new McpServer({
		name: "GitHub Read-Write MCP Server",
		version: "1.0.0",
	});

	async init() {
		const octokit = new Octokit({ auth: this.props.accessToken });

		this.server.registerTool(
			"getUserInfo",
			{
				description: "Obtiene la información del usuario autenticado en GitHub.",
			},
			async () => {
				const { data } = await octokit.rest.users.getAuthenticated();
				return {
					content: [{ text: JSON.stringify({ login: data.login, name: data.name }), type: "text" }],
				};
			},
		);

		this.server.registerTool(
			"listRepos",
			{
				description: "Lista los repositorios del usuario autenticado en GitHub.",
				inputSchema: z.object({
					per_page: z.number().optional().default(30),
				}),
			},
			async ({ per_page }) => {
				const { data } = await octokit.rest.repos.listForAuthenticatedUser({
					sort: "updated",
					per_page,
				});
				const repos = data.map((r) => ({
					full_name: r.full_name,
					private: r.private,
					default_branch: r.default_branch,
					description: r.description,
				}));
				return {
					content: [{ text: JSON.stringify(repos, null, 2), type: "text" }],
				};
			},
		);

		this.server.registerTool(
			"getFileOrDir",
			{
				description: "Lee el contenido de un archivo o lista los archivos de una carpeta en un repositorio.",
				inputSchema: z.object({
					owner: z.string().describe("Dueño del repo (ej. AngelJavier515)"),
					repo: z.string().describe("Nombre del repositorio"),
					path: z.string().default("").describe("Ruta del archivo o carpeta (vacío para la raíz)"),
					ref: z.string().optional().describe("Rama o commit (opcional)"),
				}),
			},
			async ({ owner, repo, path, ref }) => {
				const { data } = await octokit.rest.repos.getContent({ owner, repo, path, ref });
				if (Array.isArray(data)) {
					const items = data.map((item) => ({ name: item.name, path: item.path, type: item.type }));
					return { content: [{ text: JSON.stringify(items, null, 2), type: "text" }] };
				}
				if ("content" in data && data.content) {
					return {
						content: [
							{
								text: JSON.stringify(
									{ path: data.path, sha: data.sha, content: decodeBase64Utf8(data.content) },
									null,
									2,
								),
								type: "text",
							},
						],
					};
				}
				return { content: [{ text: JSON.stringify(data), type: "text" }] };
			},
		);

		this.server.registerTool(
			"createOrUpdateFile",
			{
				description: "Crea un archivo nuevo o actualiza uno existente haciendo un commit en GitHub.",
				inputSchema: z.object({
					owner: z.string().describe("Dueño del repo (ej. AngelJavier515)"),
					repo: z.string().describe("Nombre del repositorio"),
					path: z.string().describe("Ruta del archivo (ej. README.md o src/app.js)"),
					content: z.string().describe("Contenido completo del archivo"),
					message: z.string().describe("Mensaje del commit"),
					branch: z.string().optional().describe("Rama destino (opcional, usa la default si se omite)"),
				}),
			},
			async ({ owner, repo, path, content, message, branch }) => {
				let sha: string | undefined;
				try {
					const existing = await octokit.rest.repos.getContent({ owner, repo, path, ref: branch });
					if (!Array.isArray(existing.data) && "sha" in existing.data) {
						sha = existing.data.sha;
					}
				} catch (_e) {
					// Archivo nuevo
				}

				const { data } = await octokit.rest.repos.createOrUpdateFileContents({
					owner,
					repo,
					path,
					message,
					content: encodeBase64Utf8(content),
					sha,
					branch,
				});

				return {
					content: [
						{
							text: `Archivo guardado correctamente en ${path}. Commit: ${data.commit.html_url}`,
							type: "text",
						},
					],
				};
			},
		);

		this.server.registerTool(
			"createBranch",
			{
				description: "Crea una rama nueva a partir de otra rama existente.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					newBranch: z.string().describe("Nombre de la nueva rama"),
					fromBranch: z.string().default("main").describe("Rama base (ej. main)"),
				}),
			},
			async ({ owner, repo, newBranch, fromBranch }) => {
				const refData = await octokit.rest.git.getRef({
					owner,
					repo,
					ref: `heads/${fromBranch}`,
				});
				await octokit.rest.git.createRef({
					owner,
					repo,
					ref: `refs/heads/${newBranch}`,
					sha: refData.data.object.sha,
				});
				return {
					content: [{ text: `Rama '${newBranch}' creada desde '${fromBranch}'.`, type: "text" }],
				};
			},
		);

		this.server.registerTool(
			"createPullRequest",
			{
				description: "Abre un Pull Request en un repositorio de GitHub.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					title: z.string(),
					head: z.string().describe("Rama con los cambios"),
					base: z.string().default("main").describe("Rama destino (ej. main)"),
					body: z.string().optional().default(""),
				}),
			},
			async ({ owner, repo, title, head, base, body }) => {
				const { data } = await octokit.rest.pulls.create({
					owner,
					repo,
					title,
					head,
					base,
					body,
				});
				return {
					content: [{ text: `Pull Request #${data.number} creado: ${data.html_url}`, type: "text" }],
				};
			},
		);
	}
}

// Give OAuthProvider explicit ExportedHandler objects for both routes.
// This avoids passing framework/SDK handler values through an ambiguous runtime shape.
const mcpHandler = MyMCP.serve("/mcp");

const authHandler = {
	fetch(request: Request, env: any, ctx: ExecutionContext) {
		return GitHubHandler.fetch(request, env, ctx);
	},
};

export default new OAuthProvider({
	apiHandlers: {
		"/mcp": mcpHandler,
	},
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: authHandler,
	resourceMetadata: {
		resource: "https://github-mcp-server.93mrangel.workers.dev/mcp",
	},
	tokenEndpoint: "/token",
});
