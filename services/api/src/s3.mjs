/**
 * RustFS access through the standard S3 API only (no RustFS-private
 * features), so the object store can be swapped without code changes.
 * The AWS SDK is imported lazily: without it (or without credentials) the
 * presign endpoints answer 503 with an explicit code instead of faking a URL.
 */
export class ObjectStorage {
  constructor(s3Config) {
    this.cfg = s3Config;
    this.internalClient = null; // API -> RustFS (health, bucket ensure)
    this.publicClient = null; // signs URLs clients will actually open
    this.sdk = null;
    this.sdkError = null;
  }

  get configured() {
    return this.cfg.configured;
  }

  async #loadSdk() {
    if (this.sdk || this.sdkError) return this.sdk;
    try {
      const clientS3 = await import('@aws-sdk/client-s3');
      const presigner = await import('@aws-sdk/s3-request-presigner');
      this.sdk = { ...clientS3, getSignedUrl: presigner.getSignedUrl };
    } catch (err) {
      this.sdkError = err;
    }
    return this.sdk;
  }

  async #clients() {
    const sdk = await this.#loadSdk();
    if (!sdk) return null;
    if (!this.internalClient) {
      const base = {
        region: this.cfg.region,
        forcePathStyle: this.cfg.forcePathStyle,
        // Do not bake a default CRC32 checksum into presigned PUT URLs:
        // clients upload raw bytes and S3-compatible stores may reject a
        // checksum they did not compute. Only sign what we declare.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        credentials: {
          accessKeyId: this.cfg.accessKeyId,
          secretAccessKey: this.cfg.secretAccessKey,
        },
      };
      this.internalClient = new sdk.S3Client({ ...base, endpoint: this.cfg.endpoint });
      this.publicClient = new sdk.S3Client({
        ...base,
        endpoint: this.cfg.publicEndpoint || this.cfg.endpoint,
      });
    }
    return sdk;
  }

  async ping() {
    if (!this.configured) {
      return {
        status: 'not_configured',
        detail: 'S3_ENDPOINT / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY are not all set; presign endpoints will return 503.',
      };
    }
    const sdk = await this.#clients();
    if (!sdk) {
      return { status: 'error', detail: `AWS S3 SDK is not installed (${this.sdkError?.message}). Run npm install in services/api.` };
    }
    try {
      await this.internalClient.send(new sdk.HeadBucketCommand({ Bucket: this.cfg.bucket }));
      return { status: 'ok', detail: `Bucket "${this.cfg.bucket}" reachable at ${this.cfg.endpoint}.` };
    } catch (err) {
      const code = err?.name || err?.Code || 'unknown';
      return {
        status: 'error',
        detail: `Bucket "${this.cfg.bucket}" check failed (${code}): ${err.message}. ` +
          'If the bucket does not exist yet, enable S3_AUTO_CREATE_BUCKET or create it in RustFS.',
      };
    }
  }

  /** Create the bucket on first boot when explicitly enabled (Compose). */
  async ensureBucket() {
    if (!this.configured || !this.cfg.autoCreateBucket) return;
    const sdk = await this.#clients();
    if (!sdk) {
      console.error(`[atlasforge] S3 SDK unavailable, cannot ensure bucket: ${this.sdkError?.message}`);
      return;
    }
    try {
      await this.internalClient.send(new sdk.HeadBucketCommand({ Bucket: this.cfg.bucket }));
    } catch {
      try {
        await this.internalClient.send(new sdk.CreateBucketCommand({ Bucket: this.cfg.bucket }));
        console.log(`[atlasforge] Created object-storage bucket "${this.cfg.bucket}".`);
      } catch (err) {
        if (!['BucketAlreadyOwnedByYou', 'BucketAlreadyExists'].includes(err?.name)) {
          console.error(`[atlasforge] Could not create bucket "${this.cfg.bucket}": ${err.message}`);
        }
      }
    }
  }

  /**
   * Returns { url, expiresAt } or throws an Error with .code set to
   * OBJECT_STORAGE_NOT_CONFIGURED / OBJECT_STORAGE_SDK_MISSING.
   */
  async presign({ method, key, contentType, contentLength, expiresSeconds }) {
    if (!this.configured) {
      const err = new Error('Object storage is not configured (S3_ENDPOINT and credentials required).');
      err.code = 'OBJECT_STORAGE_NOT_CONFIGURED';
      err.status = 503;
      throw err;
    }
    const sdk = await this.#clients();
    if (!sdk) {
      const err = new Error('AWS S3 SDK is not installed. Run npm install in services/api.');
      err.code = 'OBJECT_STORAGE_SDK_MISSING';
      err.status = 503;
      throw err;
    }
    const expiresIn = Math.min(expiresSeconds || this.cfg.presignExpiresSeconds, 3600);
    const command = method === 'PUT'
      ? new sdk.PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
          ...(contentType ? { ContentType: contentType } : {}),
          // Signing the length binds the upload to the declared size.
          ...(contentLength ? { ContentLength: contentLength } : {}),
        })
      : new sdk.GetObjectCommand({ Bucket: this.cfg.bucket, Key: key });
    const url = await sdk.getSignedUrl(this.publicClient, command, { expiresIn });
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(), expiresIn };
  }

  /**
   * Download an object for server-side content validation (phase 1).
   * Returns { bytes, contentType, sizeBytes }. Throws coded errors:
   * OBJECT_STORAGE_NOT_CONFIGURED / OBJECT_STORAGE_SDK_MISSING (503),
   * OBJECT_NOT_FOUND (404), OBJECT_TOO_LARGE (413, above maxBytes — the
   * caller must say validation was not performed, never fake a pass).
   */
  async getObject(key, { maxBytes = 64 * 1024 * 1024 } = {}) {
    if (!this.configured) {
      const err = new Error('Object storage is not configured (S3_ENDPOINT and credentials required); content validation cannot run.');
      err.code = 'OBJECT_STORAGE_NOT_CONFIGURED';
      err.status = 503;
      throw err;
    }
    const sdk = await this.#clients();
    if (!sdk) {
      const err = new Error('AWS S3 SDK is not installed. Run npm install in services/api.');
      err.code = 'OBJECT_STORAGE_SDK_MISSING';
      err.status = 503;
      throw err;
    }
    let response;
    try {
      response = await this.internalClient.send(
        new sdk.GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }),
      );
    } catch (err) {
      if (['NoSuchKey', 'NotFound', 'NoSuchBucket'].includes(err?.name)) {
        const notFound = new Error(`Object "${key}" does not exist in storage.`);
        notFound.code = 'OBJECT_NOT_FOUND';
        notFound.status = 404;
        throw notFound;
      }
      const unavailable = new Error(`Object storage request failed (${err?.name || 'unknown'}): ${err.message}`);
      unavailable.code = 'OBJECT_STORAGE_UNAVAILABLE';
      unavailable.status = 503;
      throw unavailable;
    }
    if (response.ContentLength !== undefined && response.ContentLength > maxBytes) {
      const err = new Error(
        `Object is ${response.ContentLength} bytes, above the ${maxBytes}-byte validation limit; content was not validated.`);
      err.code = 'OBJECT_TOO_LARGE';
      err.status = 413;
      throw err;
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of response.Body) {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(
          `Object exceeds the ${maxBytes}-byte validation limit; content was not validated.`);
        err.code = 'OBJECT_TOO_LARGE';
        err.status = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    return {
      bytes: Buffer.concat(chunks),
      contentType: response.ContentType ?? null,
      sizeBytes: total,
    };
  }
}
