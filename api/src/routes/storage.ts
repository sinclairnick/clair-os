import { Hono } from "hono"
import { requireAuth } from "../auth/index.ts"
import { uploadFile } from "../lib/storage.ts"
import type { AppEnv } from "../types.ts"

export const storageRouter = new Hono<AppEnv>()

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 // matches the old nginx client_max_body_size

storageRouter.post("/upload", requireAuth, async (c) => {
    const body = await c.req.parseBody()
    const file = body["file"]

    if (!file || !(file instanceof File)) {
        return c.json({ error: "No file uploaded" }, 400)
    }

    if (file.size > MAX_UPLOAD_BYTES) {
        return c.json({ error: "File too large" }, 413)
    }

    try {
        const url = await uploadFile(c.env, file)
        return c.json({ url })
    } catch (error) {
        console.error("Upload error:", error)
        return c.json({ error: "Upload failed" }, 500)
    }
})
