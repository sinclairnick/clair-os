import type { Env } from "../config.ts"

/**
 * Uploads go to R2 under the object name alone; the bucket is fronted by the
 * `R2_PUBLIC_URL` custom domain, whose path maps directly to the object key.
 *
 * The old MinIO deployment produced URLs of the form
 * `https://home.sinclairs.app/static/clairos/<object>` (nginx stripped
 * `/static/` and proxied to MinIO, where `clairos` was the bucket). Those
 * stored URLs are rewritten to this scheme during the one-time data migration
 * — see `scripts/pg-to-d1/convert.ts` — so both old and new rows share it.
 */

/** Strip path separators so a filename can never introduce key structure. */
function sanitizeFileName(name: string) {
	return name.replace(/[/\\]/g, "_").slice(-200) || "upload"
}

export async function uploadFile(env: Env, file: File): Promise<string> {
	const key = `${Date.now()}-${sanitizeFileName(file.name)}`

	await env.BUCKET.put(key, file.stream(), {
		httpMetadata: { contentType: file.type || "application/octet-stream" },
	})

	return `${env.R2_PUBLIC_URL.replace(/\/$/, "")}/${key}`
}
