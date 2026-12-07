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

export class MyMCP extends McpAgent<Cloudflare.Env, Record<string, never>, Props> {
	server = new McpServer({
		name: "GitHub Read-Write MCP Server",
		version: "1.0.0",
	});

	async init() {
		const accessToken = this.props?.accessToken;
		if (!accessToken) throw new Error("GitHub OAuth access token is missing from the MCP session.");
		const octokit = new Octokit({ auth: accessToken });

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
			"searchCode",
			{
				description: "Busca texto, símbolos, nombres de funciones o patrones en el código de un repositorio GitHub. Devuelve rutas, enlaces y fragmentos coincidentes cuando GitHub los proporciona. Puede buscar en cualquier repositorio público o accesible por la cuenta.",
				inputSchema: z.object({
					owner: z.string().describe("Propietario del repositorio"),
					repo: z.string().describe("Nombre del repositorio"),
					query: z.string().min(1).describe("Texto o símbolo a buscar"),
					perPage: z.number().int().min(1).max(30).optional().default(10),
				}),
			},
			async ({ owner, repo, query, perPage }) => {
				const { data } = await octokit.rest.search.code({
					q: `${query} repo:${owner}/${repo}`,
					per_page: perPage,
					headers: { accept: "application/vnd.github.text-match+json" },
				});
				const matches = data.items.map((item) => ({
					name: item.name,
					path: item.path,
					html_url: item.html_url,
					repository: item.repository.full_name,
					sha: item.sha,
					text_matches: (item as any).text_matches?.map((match: any) => match.fragment) ?? [],
				}));
				return {
					content: [{ text: JSON.stringify({ total_count: data.total_count, incomplete_results: data.incomplete_results, matches }, null, 2), type: "text" }],
				};
			},
		);

		this.server.registerTool(
			"listRepositoryTree",
			{
				description: "Lista recursivamente los archivos de un repositorio GitHub en una sola llamada. Útil para explorar repositorios del SDK de Horizon y encontrar archivos sin recorrer carpeta por carpeta.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					ref: z.string().optional().describe("Rama, por defecto la rama predeterminada del repositorio"),
					pathPrefix: z.string().optional().describe("Limita los resultados a una carpeta o prefijo de ruta"),
					limit: z.number().int().min(1).max(1000).optional().default(500),
				}),
			},
			async ({ owner, repo, ref, pathPrefix, limit }) => {
				const { data: repository } = await octokit.rest.repos.get({ owner, repo });
				const selectedRef = ref || repository.default_branch;
				const branch = await octokit.rest.repos.getBranch({ owner, repo, branch: selectedRef });
				const commit = await octokit.rest.git.getCommit({ owner, repo, commit_sha: branch.data.commit.sha });
				const tree = await octokit.rest.git.getTree({
					owner,
					repo,
					tree_sha: commit.data.tree.sha,
					recursive: "true",
				});
				const entries = tree.data.tree
					.filter((entry) => entry.type === "blob" && entry.path && (!pathPrefix || entry.path.startsWith(pathPrefix)))
					.slice(0, limit)
					.map((entry) => ({ path: entry.path, sha: entry.sha, size: entry.size, url: entry.url }));
				return {
					content: [{
						text: JSON.stringify({
						repository: `${owner}/${repo}`,
						ref: selectedRef,
						commit: branch.data.commit.sha,
						total_files_in_tree: tree.data.tree.filter((entry) => entry.type === "blob").length,
						truncated_by_github: tree.data.truncated,
						returned: entries.length,
						limit,
						files: entries,
					}, null, 2),
						type: "text",
					}],
				};
			},
		);

		this.server.registerTool(
			"listWorkflows",
			{
				description: "Lista los workflows de GitHub Actions configurados en un repositorio, con su estado y ruta.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					perPage: z.number().int().min(1).max(100).optional().default(50),
				}),
			},
			async ({ owner, repo, perPage }) => {
				const { data } = await octokit.rest.actions.listRepoWorkflows({ owner, repo, per_page: perPage });
				const workflows = data.workflows.map((workflow) => ({
					id: workflow.id,
					name: workflow.name,
					path: workflow.path,
					state: workflow.state,
					html_url: workflow.html_url,
				}));
				return { content: [{ text: JSON.stringify(workflows, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"listWorkflowRuns",
			{
				description: "Consulta ejecuciones recientes de GitHub Actions para conocer si la validación o compilación pasó o falló.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					workflowId: z.union([z.string(), z.number()]).optional(),
					branch: z.string().optional(),
					perPage: z.number().int().min(1).max(100).optional().default(20),
				}),
			},
			async ({ owner, repo, workflowId, branch, perPage }) => {
				const params = { owner, repo, per_page: perPage, branch };
				const response = workflowId === undefined
					? await octokit.rest.actions.listWorkflowRunsForRepo(params)
					: await octokit.rest.actions.listWorkflowRuns({ ...params, workflow_id: workflowId });
				const runs = response.data.workflow_runs.map((run) => ({
					id: run.id,
					name: run.name,
					event: run.event,
					status: run.status,
					conclusion: run.conclusion,
					branch: run.head_branch,
					commit: run.head_sha,
					created_at: run.created_at,
					updated_at: run.updated_at,
					html_url: run.html_url,
				}));
				return { content: [{ text: JSON.stringify({ total_count: response.data.total_count, runs }, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"getWorkflowRunDetails",
			{
				description: "Obtiene el resultado de una ejecución de GitHub Actions y el estado de cada job y paso para diagnosticar fallos.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					runId: z.number().int(),
				}),
			},
			async ({ owner, repo, runId }) => {
				const [runResponse, jobsResponse] = await Promise.all([
					octokit.rest.actions.getWorkflowRun({ owner, repo, run_id: runId }),
					octokit.rest.actions.listJobsForWorkflowRun({ owner, repo, run_id: runId, per_page: 100 }),
				]);
				const run = runResponse.data;
				const jobs = jobsResponse.data.jobs.map((job) => ({
					id: job.id,
					name: job.name,
					status: job.status,
					conclusion: job.conclusion,
					started_at: job.started_at,
					completed_at: job.completed_at,
					steps: job.steps?.map((step) => ({
						name: step.name,
						status: step.status,
						conclusion: step.conclusion,
						number: step.number,
					})) ?? [],
				}));
				return {
					content: [{
						text: JSON.stringify({
							id: run.id,
							name: run.name,
						event: run.event,
							status: run.status,
							conclusion: run.conclusion,
							branch: run.head_branch,
							commit: run.head_sha,
							created_at: run.created_at,
							updated_at: run.updated_at,
							html_url: run.html_url,
							logs_url: (run as any).logs_url,
							jobs,
						}, null, 2),
						type: "text",
					}],
				};
			},
		);

		this.server.registerTool(
			"dispatchWorkflow",
			{
				description: "Inicia un workflow de GitHub Actions en la rama indicada. Úsala solo cuando el usuario haya pedido ejecutar una validación o compilación; no modifica archivos por sí sola.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					workflowId: z.union([z.string(), z.number()]).describe("ID o nombre de archivo del workflow, por ejemplo validate-content-mod.yml"),
					ref: z.string().describe("Rama o ref donde se ejecutará"),
					inputs: z.record(z.string(), z.string()).optional().describe("Inputs definidos por workflow_dispatch"),
				}),
			},
			async ({ owner, repo, workflowId, ref, inputs }) => {
				await octokit.rest.actions.createWorkflowDispatch({ owner, repo, workflow_id: workflowId, ref, inputs });
				return {
					content: [{ text: `Se solicitó la ejecución de '${workflowId}' en ${owner}/${repo} (ref: ${ref}). Consulta listWorkflowRuns para obtener el run ID y su resultado.`, type: "text" }],
				};
			},
		);

		this.server.registerTool(
			"uploadBinaryFile",
			{
				description: "Crea o actualiza un archivo binario (por ejemplo PNG) en GitHub usando contenido base64 puro, sin prefijo data:. Límite de seguridad: 5 MiB decodificados. Requiere la ruta y rama exactas.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					path: z.string(),
					base64Content: z.string().min(1).max(7000000).describe("Bytes del archivo codificados en base64, sin data URI"),
					message: z.string(),
					branch: z.string().optional(),
				}),
			},
			async ({ owner, repo, path, base64Content, message, branch }) => {
				const normalizedBase64 = base64Content.replace(/\s/g, "");
				if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(normalizedBase64)) {
					throw new Error("El contenido no es base64 válido. Envía base64 puro, sin prefijo data:.");
				}
				const decodedSize = atob(normalizedBase64).length;
				if (decodedSize > 5 * 1024 * 1024) {
					throw new Error("El archivo supera el límite de 5 MiB de esta herramienta.");
				}
				let sha: string | undefined;
				try {
					const existing = await octokit.rest.repos.getContent({ owner, repo, path, ref: branch });
					if (!Array.isArray(existing.data) && "sha" in existing.data) sha = existing.data.sha;
				} catch (error: any) {
					if (error.status !== 404) throw error;
				}
				const { data } = await octokit.rest.repos.createOrUpdateFileContents({
					owner, repo, path, message, content: normalizedBase64, sha, branch,
				});
				return {
					content: [{ text: `Archivo binario guardado en ${path}. Commit: ${data.commit.html_url}`, type: "text" }],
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
			"deleteFile",
			{
				description: "Elimina un archivo de un repositorio de GitHub creando un commit. Acción destructiva: úsala únicamente cuando el usuario haya pedido explícitamente eliminar ese archivo. Comprueba la ruta y la rama antes de ejecutarla.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					path: z.string().describe("Ruta exacta del archivo que se eliminará"),
					message: z.string().describe("Mensaje del commit de eliminación"),
					branch: z.string().optional().describe("Rama destino; si se omite, usa la rama predeterminada"),
				}),
			},
			async ({ owner, repo, path, message, branch }) => {
				const existing = await octokit.rest.repos.getContent({ owner, repo, path, ref: branch });
				if (Array.isArray(existing.data) || !("sha" in existing.data)) {
					throw new Error("La ruta indicada no corresponde a un archivo individual.");
				}
				const { data } = await octokit.rest.repos.deleteFile({
					owner,
					repo,
					path,
					message,
					sha: existing.data.sha,
					branch,
				});
				return {
					content: [{ text: `Archivo '${path}' eliminado de ${branch || "la rama predeterminada"}. Commit: ${data.commit.html_url}`, type: "text" }],
				};
			},
		);

		this.server.registerTool(
			"deleteBranch",
			{
				description: "Elimina una rama de GitHub. Acción destructiva: úsala únicamente cuando el usuario haya pedido explícitamente eliminar esa rama. La rama predeterminada está protegida y no se puede eliminar con esta herramienta.",
				inputSchema: z.object({
					owner: z.string(),
					repo: z.string(),
					branch: z.string().describe("Nombre exacto de la rama que se eliminará, sin refs/heads/"),
				}),
			},
			async ({ owner, repo, branch }) => {
				const { data: repository } = await octokit.rest.repos.get({ owner, repo });
				if (branch === repository.default_branch) {
					throw new Error(`Por seguridad, no se permite eliminar la rama predeterminada '${repository.default_branch}'.`);
				}
				await octokit.rest.git.deleteRef({ owner, repo, ref: `heads/${branch}` });
				return {
					content: [{ text: `Rama '${branch}' eliminada correctamente de ${owner}/${repo}.`, type: "text" }],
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
