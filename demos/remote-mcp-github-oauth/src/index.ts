import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { Octokit } from "octokit";
import { z } from "zod";
import { unzipSync, strFromU8 } from "fflate";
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
		version: "1.4.0",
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
			"getWorkflowRunLogs",
			{
				description: "Descarga y extrae los logs de GitHub Actions para diagnosticar errores reales de compilación. Devuelve archivos .txt con límite de salida para evitar respuestas gigantes.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), runId: z.number().int(), maxCharsPerFile: z.number().int().min(1000).max(60000).optional().default(30000) }),
			},
			async ({ owner, repo, runId, maxCharsPerFile }) => {
				const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/logs`, {
					headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "github-mcp-server" },
					redirect: "follow",
				});
				if (!response.ok) throw new Error(`No se pudieron descargar los logs (HTTP ${response.status}).`);
				const archive = new Uint8Array(await response.arrayBuffer());
				if (archive.byteLength > 25 * 1024 * 1024) throw new Error("El ZIP de logs supera el límite de 25 MiB; consulta los logs desde GitHub Actions.");
				const files = unzipSync(archive);
				let remaining = 250000;
				const logs = Object.entries(files).filter(([name]) => name.endsWith(".txt")).map(([name, bytes]) => {
					const raw = strFromU8(bytes);
					const limit = Math.min(maxCharsPerFile, remaining);
					const content = raw.slice(0, Math.max(0, limit));
					remaining -= content.length;
					return { file: name, chars: raw.length, truncated: raw.length > content.length, content };
				}).filter((file) => file.content.length > 0);
				return { content: [{ text: JSON.stringify({ runId, archiveBytes: archive.byteLength, files: logs, note: remaining <= 0 ? "Se alcanzó el límite global de salida de logs." : undefined }, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"waitForWorkflowRun",
			{
				description: "Espera de forma acotada a que una ejecución de GitHub Actions termine y devuelve su estado final. Si el tiempo se agota, devuelve el estado actual para poder volver a esperar.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), runId: z.number().int(), maxWaitSeconds: z.number().int().min(5).max(120).optional().default(60), pollIntervalSeconds: z.number().int().min(2).max(15).optional().default(5) }),
			},
			async ({ owner, repo, runId, maxWaitSeconds, pollIntervalSeconds }) => {
				const deadline = Date.now() + maxWaitSeconds * 1000;
				let run: any;
				do {
					const response = await octokit.rest.actions.getWorkflowRun({ owner, repo, run_id: runId });
					run = response.data;
					if (run.status === "completed") break;
					const remaining = deadline - Date.now();
					if (remaining <= 0) break;
					await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalSeconds * 1000, remaining)));
				} while (Date.now() < deadline);
				return { content: [{ text: JSON.stringify({ runId, status: run.status, conclusion: run.conclusion, completed: run.status === "completed", timedOut: run.status !== "completed", html_url: run.html_url, updated_at: run.updated_at }, null, 2), type: "text" }] };
			},
		);


		this.server.registerTool(
			"runCreateLiteWorkbench",
			{
				description: "Ejecuta tareas predefinidas en un runner Linux efímero con Rust estable y acceso a red para el repositorio AngelJavier5115/create-lite-horizon. Tareas: build-hmod o validate-content. No acepta comandos shell arbitrarios. Úsala cuando el usuario solicite compilar o validar.",
				inputSchema: z.object({
					task: z.enum(["build-hmod", "validate-content", "cargo-check", "cargo-test"]),
					ref: z.string().optional().default("main"),
					rustProjectPath: z.string().optional().default("rust").describe("Ruta relativa de la crate Rust; solo se usa en cargo-check/cargo-test."),
				}),
			},
			async ({ task, ref, rustProjectPath }) => {
				await octokit.rest.actions.createWorkflowDispatch({
					owner: "AngelJavier5115",
					repo: "create-lite-horizon",
					workflow_id: "rust-workbench.yml",
					ref: "main",
					inputs: { task, ref, rustProjectPath },
				});
				return { content: [{ text: JSON.stringify({ requested: true, repository: "AngelJavier5115/create-lite-horizon", workflow: "rust-workbench.yml", task, ref, rustProjectPath, next_step: "Usa listWorkflowRuns para obtener el run ID; después getWorkflowRunDetails y listWorkflowArtifacts." }, null, 2), type: "text" }] };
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
			"listWorkflowArtifacts",
			{
				description: "Lista los artefactos descargables de una ejecución de GitHub Actions, incluyendo ID, nombre, tamaño, expiración y URL.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), runId: z.number().int(), perPage: z.number().int().min(1).max(100).optional().default(100) }),
			},
			async ({ owner, repo, runId, perPage }) => {
				const { data } = await octokit.rest.actions.listWorkflowRunArtifacts({ owner, repo, run_id: runId, per_page: perPage });
				const artifacts = data.artifacts.map((a) => ({ id: a.id, name: a.name, size_in_bytes: a.size_in_bytes, expired: a.expired, created_at: a.created_at, expires_at: a.expires_at, archive_download_url: a.archive_download_url }));
				return { content: [{ text: JSON.stringify({ total_count: data.total_count, artifacts }, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"downloadWorkflowArtifact",
			{
				description: "Descarga un artefacto ZIP de GitHub Actions y devuelve su contenido en base64 para que el agente pueda inspeccionarlo. Por seguridad limita la descarga a 8 MiB; para artefactos mayores devuelve un error con indicación de usar la URL de GitHub.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), artifactId: z.number().int() }),
			},
			async ({ owner, repo, artifactId }) => {
				const { data: artifact } = await octokit.rest.actions.getArtifact({ owner, repo, artifact_id: artifactId });
				if (artifact.expired) throw new Error("El artefacto ya expiró en GitHub Actions.");
				if (artifact.size_in_bytes > 8 * 1024 * 1024) throw new Error(`El artefacto pesa ${artifact.size_in_bytes} bytes y supera el límite MCP de 8 MiB. Descárgalo desde: ${artifact.archive_download_url}`);
				const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/artifacts/${artifactId}/zip`, {
					headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "github-mcp-server" },
					redirect: "follow",
				});
				if (!response.ok) throw new Error(`GitHub no pudo descargar el artefacto (HTTP ${response.status}).`);
				const bytes = new Uint8Array(await response.arrayBuffer());
				if (bytes.byteLength > 8 * 1024 * 1024) throw new Error("La descarga supera el límite de 8 MiB.");
				let binary = "";
				for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
				return { content: [{ text: JSON.stringify({ artifact_id: artifactId, name: artifact.name, size_in_bytes: bytes.byteLength, format: "zip", base64: btoa(binary) }), type: "text" }] };
			},
		);


		this.server.registerTool(
			"getWorkflowArtifactDownloadUrl",
			{
				description: "Obtiene el enlace autenticado de descarga de un artefacto de GitHub Actions y sus metadatos. Útil para abrir el ZIP desde GitHub cuando el agente no necesita transportar el binario por MCP.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), artifactId: z.number().int() }),
			},
			async ({ owner, repo, artifactId }) => {
				const { data } = await octokit.rest.actions.getArtifact({ owner, repo, artifact_id: artifactId });
				if (data.expired) throw new Error("El artefacto ya expiró.");
				return { content: [{ text: JSON.stringify({ id: data.id, name: data.name, size_in_bytes: data.size_in_bytes, expires_at: data.expires_at, archive_download_url: data.archive_download_url, requires_github_authorization: true, note: "Este enlace descarga directamente desde GitHub; para un enlace temporal público y transferencia robusta de IPA se requiere habilitar almacenamiento R2." }, null, 2), type: "text" }] };
			},
		);



		this.server.registerTool(
			"publishWorkflowArtifactAsReleaseAsset",
			{
				description: "Transfiere un artefacto grande de GitHub Actions directamente a un GitHub Release prerelease y devuelve un enlace de descarga del ZIP. Admite archivos mucho mayores que el límite de respuesta MCP; crea un release visible en el repositorio. Requiere confirmación explícita PUBLISH.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), artifactId: z.number().int(), confirmation: z.literal("PUBLISH") }),
			},
			async ({ owner, repo, artifactId }) => {
				const { data: artifact } = await octokit.rest.actions.getArtifact({ owner, repo, artifact_id: artifactId });
				if (artifact.expired) throw new Error("El artefacto ya expiró en GitHub Actions.");
				const tagName = `mcp-artifact-${artifactId}`;
				let release: any;
				try {
					const existing = await octokit.rest.repos.getReleaseByTag({ owner, repo, tag: tagName });
					release = existing.data;
				} catch (error: any) {
					if (error.status !== 404) throw error;
					const { data: run } = await octokit.rest.actions.getWorkflowRun({ owner, repo, run_id: artifact.workflow_run?.id ?? 0 });
					const created = await octokit.rest.repos.createRelease({
						owner, repo, tag_name: tagName, target_commitish: run.head_sha,
						name: `CI artifact: ${artifact.name}`,
						body: `Temporary prerelease asset exported from GitHub Actions artifact ${artifact.id} (run ${artifact.workflow_run?.id ?? "unknown"}). Source artifact expires: ${artifact.expires_at}.`,
						draft: false, prerelease: true,
					});
					release = created.data;
				}
				const assetName = `${artifact.name.replace(/[^A-Za-z0-9._-]/g, "-")}.zip`;
				const existingAsset = release.assets?.find((asset: any) => asset.name === assetName);
				if (existingAsset) {
					return { content: [{ text: JSON.stringify({ release_url: release.html_url, download_url: existingAsset.browser_download_url, asset_name: existingAsset.name, size: existingAsset.size, already_published: true }, null, 2), type: "text" }] };
				}
				const source = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/artifacts/${artifactId}/zip`, {
					headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "github-mcp-server" },
					redirect: "follow",
				});
				if (!source.ok || !source.body) throw new Error(`No se pudo obtener el ZIP del artefacto (HTTP ${source.status}).`);
				const uploadUrl = `https://uploads.github.com/repos/${owner}/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(assetName)}`;
				const uploaded = await fetch(uploadUrl, {
					method: "POST",
					headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "Content-Type": "application/zip", "Content-Length": String(artifact.size_in_bytes), "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "github-mcp-server" },
					body: source.body,
				});
				if (!uploaded.ok) throw new Error(`GitHub Release no aceptó el archivo (HTTP ${uploaded.status}). El prerelease puede existir sin el asset.`);
				const asset = await uploaded.json() as any;
				return { content: [{ text: JSON.stringify({ release_url: release.html_url, download_url: asset.browser_download_url, asset_name: asset.name, size: asset.size, prerelease: true, note: "El archivo se publica como ZIP del artefacto. Si el repositorio es público, el enlace puede descargarse sin iniciar sesión; si es privado, se requiere acceso al repositorio." }, null, 2), type: "text" }] };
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


		// Issues: lectura, creación y conversación.
		this.server.registerTool(
			"listIssues",
			{
				description: "Lista issues de un repositorio, con filtros por estado, etiquetas y paginación. Por defecto excluye PRs.",
				inputSchema: z.object({
					owner: z.string(), repo: z.string(),
					state: z.enum(["open", "closed", "all"]).optional().default("open"),
					labels: z.array(z.string()).optional(),
					perPage: z.number().int().min(1).max(100).optional().default(30),
					page: z.number().int().min(1).optional().default(1),
				}),
			},
			async ({ owner, repo, state, labels, perPage, page }) => {
				const { data } = await octokit.rest.issues.listForRepo({ owner, repo, state, labels: labels?.join(","), per_page: perPage, page });
				const issues = data.filter((item) => !("pull_request" in item)).map((item) => ({
					number: item.number, title: item.title, state: item.state, body: item.body,
					user: item.user?.login, labels: item.labels.map((label) => typeof label === "string" ? label : label.name),
					created_at: item.created_at, updated_at: item.updated_at, html_url: item.html_url,
				}));
				return { content: [{ text: JSON.stringify(issues, null, 2), type: "text" }] };
			},
		);


		this.server.registerTool(
			"updateIssue",
			{
				description: "Edita los campos indicados de un issue: título, cuerpo, estado, etiquetas y asignados. Los campos omitidos permanecen sin cambios.",
				inputSchema: z.object({
					owner: z.string(), repo: z.string(), issueNumber: z.number().int(),
					title: z.string().optional(), body: z.string().optional(),
					state: z.enum(["open", "closed"]).optional(),
					labels: z.array(z.string()).optional(), assignees: z.array(z.string()).optional(),
				}),
			},
			async ({ owner, repo, issueNumber, ...fields }) => {
				const update: any = {};
				if (fields.title !== undefined) update.title = fields.title;
				if (fields.body !== undefined) update.body = fields.body;
				if (fields.state !== undefined) update.state = fields.state;
				if (fields.labels !== undefined) update.labels = fields.labels;
				if (fields.assignees !== undefined) update.assignees = fields.assignees;
				if (Object.keys(update).length === 0) throw new Error("Indica al menos un campo para actualizar.");
				const { data } = await octokit.rest.issues.update({ owner, repo, issue_number: issueNumber, ...update });
				return { content: [{ text: JSON.stringify({ number: data.number, title: data.title, state: data.state, labels: data.labels.map((x) => typeof x === "string" ? x : x.name), assignees: data.assignees?.map((x) => x.login) ?? [], html_url: data.html_url }, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"closeIssue",
			{
				description: "Cierra un issue sin eliminarlo. Acción de escritura: úsala solo cuando el usuario haya pedido cerrar ese issue.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), issueNumber: z.number().int(), stateReason: z.enum(["completed", "not_planned"]).optional().default("completed") }),
			},
			async ({ owner, repo, issueNumber, stateReason }) => {
				const { data } = await octokit.rest.issues.update({ owner, repo, issue_number: issueNumber, state: "closed", state_reason: stateReason });
				return { content: [{ text: JSON.stringify({ number: data.number, state: data.state, state_reason: data.state_reason, html_url: data.html_url }, null, 2), type: "text" }] };
			},
		);


		this.server.registerTool(
			"deleteIssue",
			{
				description: "Elimina permanentemente un issue de GitHub mediante GraphQL. Operación destructiva e irreversible: requiere confirmación explícita DELETE y no debe usarse para Pull Requests.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), issueNumber: z.number().int(), confirmation: z.literal("DELETE") }),
			},
			async ({ owner, repo, issueNumber }) => {
				const { data: issue } = await octokit.rest.issues.get({ owner, repo, issue_number: issueNumber });
				if ("pull_request" in issue) throw new Error("GitHub no ofrece una operación soportada para eliminar Pull Requests. Puedes cerrarlo y eliminar su rama, pero el registro del PR permanece.");
				const result: any = await octokit.graphql(
					"mutation DeleteIssue($input: DeleteIssueInput!) { deleteIssue(input: $input) { clientMutationId } }",
					{ input: { issueId: issue.node_id } },
				);
				return { content: [{ text: JSON.stringify({ deleted: Boolean(result.deleteIssue), issueNumber, repository: `${owner}/${repo}` }, null, 2), type: "text" }] };
			},
		);


		this.server.registerTool(
			"getIssue",
			{
				description: "Lee un issue completo y sus comentarios de conversación.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), issueNumber: z.number().int() }),
			},
			async ({ owner, repo, issueNumber }) => {
				const [issueResponse, commentsResponse] = await Promise.all([
					octokit.rest.issues.get({ owner, repo, issue_number: issueNumber }),
					octokit.rest.issues.listComments({ owner, repo, issue_number: issueNumber, per_page: 100 }),
				]);
				const issue = issueResponse.data;
				return { content: [{ text: JSON.stringify({
					number: issue.number, title: issue.title, state: issue.state, body: issue.body,
					user: issue.user?.login, labels: issue.labels.map((label) => typeof label === "string" ? label : label.name),
					assignees: issue.assignees?.map((user) => user.login) ?? [], created_at: issue.created_at,
					updated_at: issue.updated_at, html_url: issue.html_url,
					comments: commentsResponse.data.map((comment) => ({ id: comment.id, user: comment.user?.login, body: comment.body, created_at: comment.created_at, html_url: comment.html_url })),
				}, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"createIssue",
			{
				description: "Crea un issue en GitHub. Solo crea el issue solicitado; no lo asigna ni etiqueta salvo que se indiquen.",
				inputSchema: z.object({
					owner: z.string(), repo: z.string(), title: z.string().min(1), body: z.string().optional(),
					labels: z.array(z.string()).optional(), assignees: z.array(z.string()).optional(),
				}),
			},
			async ({ owner, repo, title, body, labels, assignees }) => {
				const { data } = await octokit.rest.issues.create({ owner, repo, title, body, labels, assignees });
				return { content: [{ text: JSON.stringify({ number: data.number, title: data.title, html_url: data.html_url, state: data.state }, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"commentOnIssue",
			{
				description: "Publica un comentario en un issue. Úsala solo cuando el usuario haya pedido responder o comentar.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), issueNumber: z.number().int(), body: z.string().min(1) }),
			},
			async ({ owner, repo, issueNumber, body }) => {
				const { data } = await octokit.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
				return { content: [{ text: JSON.stringify({ id: data.id, html_url: data.html_url, created_at: data.created_at }, null, 2), type: "text" }] };
			},
		);

		// Pull requests: inspección del diff, comentarios, revisiones y merge.
		this.server.registerTool(
			"listPullRequests",
			{
				description: "Lista pull requests con filtros por estado y rama base, incluyendo ramas y enlaces.",
				inputSchema: z.object({
					owner: z.string(), repo: z.string(),
					state: z.enum(["open", "closed", "all"]).optional().default("open"),
					base: z.string().optional(), perPage: z.number().int().min(1).max(100).optional().default(30),
					page: z.number().int().min(1).optional().default(1),
				}),
			},
			async ({ owner, repo, state, base, perPage, page }) => {
				const { data } = await octokit.rest.pulls.list({ owner, repo, state, base, per_page: perPage, page, sort: "updated", direction: "desc" });
				const prs = data.map((pr) => ({
					number: pr.number, title: pr.title, state: pr.state, draft: pr.draft,
					user: pr.user?.login, head: pr.head.ref, head_sha: pr.head.sha, base: pr.base.ref,
					created_at: pr.created_at, updated_at: pr.updated_at, html_url: pr.html_url,
				}));
				return { content: [{ text: JSON.stringify(prs, null, 2), type: "text" }] };
			},
		);


		this.server.registerTool(
			"closePullRequest",
			{
				description: "Cierra un pull request sin fusionarlo. No elimina el registro ni los commits. Úsala solo cuando el usuario haya pedido cerrar ese PR.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), pullNumber: z.number().int() }),
			},
			async ({ owner, repo, pullNumber }) => {
				const { data } = await octokit.rest.pulls.update({ owner, repo, pull_number: pullNumber, state: "closed" });
				return { content: [{ text: JSON.stringify({ number: data.number, state: data.state, merged: data.merged, html_url: data.html_url }, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"getPullRequest",
			{
				description: "Lee los metadatos de un PR y obtiene sus archivos modificados con estadísticas y patch/diff por archivo. Revisa el diff antes de aprobar o fusionar.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), pullNumber: z.number().int() }),
			},
			async ({ owner, repo, pullNumber }) => {
				const [prResponse, filesResponse, reviewsResponse] = await Promise.all([
					octokit.rest.pulls.get({ owner, repo, pull_number: pullNumber }),
					octokit.rest.pulls.listFiles({ owner, repo, pull_number: pullNumber, per_page: 100 }),
					octokit.rest.pulls.listReviews({ owner, repo, pull_number: pullNumber, per_page: 100 }),
				]);
				const pr = prResponse.data;
				return { content: [{ text: JSON.stringify({
					number: pr.number, title: pr.title, body: pr.body, state: pr.state, draft: pr.draft,
					merged: pr.merged, mergeable: pr.mergeable, mergeable_state: pr.mergeable_state,
					user: pr.user?.login, head: { ref: pr.head.ref, sha: pr.head.sha }, base: { ref: pr.base.ref, sha: pr.base.sha },
					commits: pr.commits, changed_files: pr.changed_files, additions: pr.additions, deletions: pr.deletions,
					created_at: pr.created_at, updated_at: pr.updated_at, html_url: pr.html_url,
					files: filesResponse.data.map((file) => ({ filename: file.filename, status: file.status, additions: file.additions, deletions: file.deletions, changes: file.changes, patch: file.patch })),
					reviews: reviewsResponse.data.map((review) => ({ id: review.id, user: review.user?.login, state: review.state, body: review.body, submitted_at: review.submitted_at })),
				}, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"listPullRequestComments",
			{
				description: "Obtiene comentarios generales y comentarios de revisión en línea de un PR.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), pullNumber: z.number().int() }),
			},
			async ({ owner, repo, pullNumber }) => {
				const [conversation, inline] = await Promise.all([
					octokit.rest.issues.listComments({ owner, repo, issue_number: pullNumber, per_page: 100 }),
					octokit.rest.pulls.listReviewComments({ owner, repo, pull_number: pullNumber, per_page: 100 }),
				]);
				return { content: [{ text: JSON.stringify({
					conversation_comments: conversation.data.map((c) => ({ id: c.id, user: c.user?.login, body: c.body, created_at: c.created_at, html_url: c.html_url })),
					review_comments: inline.data.map((c) => ({ id: c.id, user: c.user?.login, path: c.path, line: c.line, body: c.body, created_at: c.created_at, html_url: c.html_url })),
				}, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"commentOnPullRequest",
			{
				description: "Publica un comentario general en la conversación de un PR. Úsala solo cuando el usuario haya pedido comentar.",
				inputSchema: z.object({ owner: z.string(), repo: z.string(), pullNumber: z.number().int(), body: z.string().min(1) }),
			},
			async ({ owner, repo, pullNumber, body }) => {
				const { data } = await octokit.rest.issues.createComment({ owner, repo, issue_number: pullNumber, body });
				return { content: [{ text: JSON.stringify({ id: data.id, html_url: data.html_url, created_at: data.created_at }, null, 2), type: "text" }] };
			},
		);

		this.server.registerTool(
			"reviewPullRequest",
			{
				description: "Envía una revisión formal de un PR: APPROVE, REQUEST_CHANGES o COMMENT. Revisa primero el PR y su diff. No apruebes ni solicites cambios sin que el usuario lo haya pedido explícitamente.",
				inputSchema: z.object({
					owner: z.string(), repo: z.string(), pullNumber: z.number().int(),
					event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
					body: z.string().optional(),
				}),
			},
			async ({ owner, repo, pullNumber, event, body }) => {
				if (event !== "APPROVE" && !body?.trim()) throw new Error("Incluye el texto de la revisión para REQUEST_CHANGES o COMMENT.");
				const { data } = await octokit.rest.pulls.createReview({ owner, repo, pull_number: pullNumber, event, body });
				return { content: [{ text: JSON.stringify({ id: data.id, state: data.state, html_url: data.html_url, submitted_at: data.submitted_at }, null, 2), type: "text" }] };
			},
		);


		this.server.registerTool(
			"commentOnPullRequestLines",
			{
				description: "Publica comentarios de revisión en líneas concretas del diff de un Pull Request. Comprueba primero que cada ruta y línea pertenecen al diff actual.",
				inputSchema: z.object({
					owner: z.string(), repo: z.string(), pullNumber: z.number().int(),
					body: z.string().optional(),
					comments: z.array(z.object({ path: z.string().min(1), line: z.number().int().min(1), side: z.enum(["LEFT", "RIGHT"]).optional().default("RIGHT"), body: z.string().min(1), start_line: z.number().int().min(1).optional(), start_side: z.enum(["LEFT", "RIGHT"]).optional() })).min(1).max(20),
				}),
			},
			async ({ owner, repo, pullNumber, body, comments }) => {
				const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: pullNumber });
				const { data } = await octokit.rest.pulls.createReview({
					owner, repo, pull_number: pullNumber, commit_id: pr.head.sha, event: "COMMENT",
					body: body || "Comentarios específicos sobre el diff.",
					comments: comments.map((comment) => ({ path: comment.path, line: comment.line, side: comment.side, body: comment.body, start_line: comment.start_line, start_side: comment.start_side })),
				});
				return { content: [{ text: JSON.stringify({ review_id: data.id, state: data.state, html_url: data.html_url, submitted_at: data.submitted_at, inline_comments: comments.length }, null, 2), type: "text" }] };
			},
		);


		this.server.registerTool(
			"mergePullRequest",
			{
				description: "Fusiona inmediatamente un PR. Acción irreversible: úsala únicamente tras una instrucción explícita del usuario para fusionar ese PR. Comprueba estado, checks, revisiones y diff; usa expectedHeadSha para evitar fusionar si la rama cambió.",
				inputSchema: z.object({
					owner: z.string(), repo: z.string(), pullNumber: z.number().int(),
					mergeMethod: z.enum(["merge", "squash", "rebase"]).optional().default("squash"),
					expectedHeadSha: z.string().optional(),
				}),
			},
			async ({ owner, repo, pullNumber, mergeMethod, expectedHeadSha }) => {
				if (!expectedHeadSha) throw new Error("Se requiere expectedHeadSha: consulta primero el PR y confirma el SHA actual de head.");
				const { data } = await octokit.rest.pulls.merge({ owner, repo, pull_number: pullNumber, merge_method: mergeMethod, sha: expectedHeadSha });
				return { content: [{ text: JSON.stringify({ merged: data.merged, sha: data.sha, message: data.message }, null, 2), type: "text" }] };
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
