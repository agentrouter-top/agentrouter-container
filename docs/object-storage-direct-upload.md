# Pluggable Object Storage & Presigned Direct Upload Guide

`agentrouter-container` uses a vendor-neutral `ObjectStorageProvider` abstraction with two built-in backends:

- **`STORAGE_PROVIDER=local`** *(default)* — Stores sandbox files on the container's local PVC (`STORAGE_DIR`). 100% backward-compatible with all existing deployments.
- **`STORAGE_PROVIDER=s3`** — Pure-Node AWS SigV4 client (zero AWS SDK bloat) compatible with **Tencent Cloud COS**, **Alibaba Cloud OSS (S3-compatible endpoint)**, **Cloudflare R2**, **MinIO**, and **AWS S3**. Supports server-side `CopyObject` deduplication, streaming auto-multipart uploads, and browser **Presigned Direct Upload** bypassing container pod bandwidth and RAM.

---

## 1. Environment Variables

| Variable | Required (`s3`) | Default | Description |
| --- | --- | --- | --- |
| `STORAGE_PROVIDER` | Yes (`s3`) | `local` | Storage backend: `local` or `s3`. |
| `S3_ENDPOINT` | Yes | — | S3-compatible API origin used by the container backend (e.g. `https://cos.ap-guangzhou.myqcloud.com`, or an internal VPC endpoint). |
| `S3_REGION` | Yes | — | Bucket region (e.g. `ap-guangzhou`, `oss-cn-hangzhou`, `auto`, `us-east-1`). |
| `S3_BUCKET` | Yes | — | Target bucket name (for Tencent COS include the `-<APPID>` suffix, e.g. `ar-files-1250000000`). |
| `S3_ACCESS_KEY_ID` | Yes | — | Access key ID / Tencent `SecretId` / Alibaba `AccessKeyId` / R2 Access Key ID. |
| `S3_SECRET_ACCESS_KEY` | Yes | — | Secret key / Tencent `SecretKey` / Alibaba `AccessKeySecret` / R2 Secret Access Key. |
| `S3_PUBLIC_ENDPOINT` | No | `S3_ENDPOINT` | Public or domestic acceleration origin used **only** for browser presigned PUT/GET URLs (e.g. `https://cos.accelerate.myqcloud.com`). |
| `S3_FORCE_PATH_STYLE` | No | `false` | Set `true` for path-style URLs (`<endpoint>/<bucket>/<key>`) such as MinIO or Cloudflare R2. Keep `false` (virtual-host style) for Tencent COS & Alibaba OSS. |
| `S3_KEY_PREFIX` | No | *(empty)* | Optional prefix prepended to every object key (e.g. `containers/ad-5sg5vnk2pl`) so multiple containers can share one bucket safely. |
| `S3_PRESIGN_EXPIRES_SECONDS` | No | `900` | Presigned URL lifetime in seconds (`60`–`604800`; default 15 minutes). |

> **Security Note**: Never expose `S3_ACCESS_KEY_ID` or `S3_SECRET_ACCESS_KEY` to browser code. The container backend signs short-lived, single-object URLs with `Content-Length` binding and verifies the uploaded object via `HEAD` before registering it in PostgreSQL.

---

## 2. Provider Setup Recipes

### A. Tencent Cloud COS (腾讯云 COS — Recommended for Mainland China Customers)

Tencent COS natively supports AWS Signature Version 4 on both standard regional domains and global/domestic acceleration domains.

```env
STORAGE_PROVIDER=s3
S3_ENDPOINT=https://cos.ap-guangzhou.myqcloud.com
# Optional: use global/domestic transfer acceleration for browser direct uploads:
S3_PUBLIC_ENDPOINT=https://cos.accelerate.myqcloud.com
S3_REGION=ap-guangzhou
S3_BUCKET=agentrouter-prod-1251234567
S3_ACCESS_KEY_ID=<COS_SECRET_ID>
S3_SECRET_ACCESS_KEY=<COS_SECRET_KEY>
S3_FORCE_PATH_STYLE=false
S3_KEY_PREFIX=containers/app-example
```

> **Tip (Same-Region VPC)**: If the container pod runs in Tencent Cloud Guangzhou, you can point `S3_ENDPOINT=https://cos-internal.ap-guangzhou.tencentcos.cn` for free private-network server traffic while keeping `S3_PUBLIC_ENDPOINT=https://cos.ap-guangzhou.myqcloud.com` for browsers.

**Required COS Bucket CORS Rule** (COS Console → 安全管理 → 跨域访问 CORS 设置):

```json
[
  {
    "AllowedOrigins": [
      "https://*.agentrouter.art",
      "https://*.agentrouter.top"
    ],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["Content-Type", "Content-Length", "x-amz-*"],
    "ExposeHeaders": ["ETag", "Content-Length", "x-cos-request-id"],
    "MaxAgeSeconds": 3600
  }
]
```

---

### B. Alibaba Cloud OSS (阿里云 OSS — S3-Compatible Endpoint)

Alibaba Cloud OSS supports AWS SigV4 via its S3-compatible virtual-host endpoints.

```env
STORAGE_PROVIDER=s3
S3_ENDPOINT=https://s3.oss-cn-hangzhou.aliyuncs.com
S3_PUBLIC_ENDPOINT=https://s3.oss-cn-hangzhou.aliyuncs.com
S3_REGION=oss-cn-hangzhou
S3_BUCKET=agentrouter-prod-hz
S3_ACCESS_KEY_ID=<OSS_ACCESS_KEY_ID>
S3_SECRET_ACCESS_KEY=<OSS_ACCESS_KEY_SECRET>
S3_FORCE_PATH_STYLE=false
S3_KEY_PREFIX=containers/app-example
```

**Required OSS Bucket CORS Rule** (OSS Console → 数据安全 → 跨域设置):

- **来源 (Allowed Origins)**: `https://*.agentrouter.art` (add your exact production origins)
- **允许 Methods**: `PUT`, `GET`, `HEAD`
- **允许 Headers**: `Content-Type`, `Content-Length`, `x-amz-*`
- **暴露 Headers**: `ETag`, `x-oss-request-id`
- **缓存时间 (MaxAge)**: `3600`

---

### C. Cloudflare R2

```env
STORAGE_PROVIDER=s3
S3_ENDPOINT=https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com
S3_REGION=auto
S3_BUCKET=agentrouter-sandbox
S3_ACCESS_KEY_ID=<R2_ACCESS_KEY_ID>
S3_SECRET_ACCESS_KEY=<R2_SECRET_ACCESS_KEY>
S3_FORCE_PATH_STYLE=true
S3_KEY_PREFIX=containers/app-example
```

**Required R2 Bucket CORS Rule** (Cloudflare Dashboard → R2 → Bucket → Settings → CORS Policy):

```json
[
  {
    "AllowedOrigins": [
      "https://dev-app-example.agentrouter.art"
    ],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["Content-Type", "Content-Length"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

---

### D. MinIO / Self-Hosted S3

```env
STORAGE_PROVIDER=s3
S3_ENDPOINT=http://minio.internal:9000
S3_PUBLIC_ENDPOINT=https://s3.example.com
S3_REGION=us-east-1
S3_BUCKET=agentrouter-sandbox
S3_ACCESS_KEY_ID=<MINIO_ACCESS_KEY>
S3_SECRET_ACCESS_KEY=<MINIO_SECRET_KEY>
S3_FORCE_PATH_STYLE=true
```

---

## 3. Presigned Direct Upload API Flow

When `STORAGE_PROVIDER=local`, both endpoints gracefully return **`501 Not Implemented`** with `error.code = "direct_upload_not_configured"` so clients fall back to streaming `POST /api/container/v1/projects/:id/files`.

When `STORAGE_PROVIDER=s3`:

1. **Request Presigned PUT URL**:
   ```http
   POST /api/container/v1/projects/:projectId/files/presign
   Content-Type: application/json

   {
     "filename": "技术标书.pdf",
     "relativePath": "投标资料/技术标书.pdf",
     "mimeType": "application/pdf",
     "bytes": 15728640,
     "sha256": "<optional 64-char lowercase hex>"
   }
   ```
   - Enforces project access, `uploadUnlocked` / `purged` / `closed` guards, `maxUploadBytes`, and `maxProjectStorageBytes` (20 GB quota) **before** signing.
   - Returns `{ uploadToken, fileId, key, uploadUrl, method: "PUT", headers, expiresAt, expiresInSeconds }`.
2. **Browser Direct Upload to COS / OSS / R2**:
   ```js
   const res = await fetch(presign.uploadUrl, {
     method: 'PUT',
     headers: { 'Content-Type': presign.headers['Content-Type'] },
     body: file,
   })
   ```
   Bytes travel directly from the customer's browser to the domestic COS/OSS POP without touching the container pod.
3. **Verify & Commit Metadata**:
   ```http
   POST /api/container/v1/projects/:projectId/files/presign/complete
   Content-Type: application/json

   {
     "uploadToken": "<HMAC-signed token from step 1>",
     "sha256": "<optional 64-char hex>"
   }
   ```
   - Verifies the HMAC-signed `uploadToken` (binding `projectId`, `subject`, `fileId`, `key`, `area`, `relativePath`, `filename`, `mimeType`, `expectedBytes`, and expiry — preventing cross-project key hijacking!).
   - Performs server-side `HEAD` against S3/COS/OSS to confirm the object actually exists and its real byte size (`<= maxUploadBytes`, and matches declared size when non-zero).
   - Atomically checks the **20 GB project storage quota** inside a `FOR UPDATE` PostgreSQL transaction and inserts the `sandbox_files` row (deleting the orphan object if quota is exceeded).
   - Returns `201 Created` with `{ file }`.
