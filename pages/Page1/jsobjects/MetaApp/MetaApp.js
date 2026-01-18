export default {
  // -----------------------------
  // Utilities
  // -----------------------------
  _rowsRefreshInFlight: false,

  async refreshRowsDebounced(force = false) {
    if (this._rowsRefreshInFlight) return;

    const now = Date.now();
    const last = Number(appsmith?.store?._lastRowsRefreshTs || 0);

    if (!force && now - last < 1500) return;

    this._rowsRefreshInFlight = true;
    try {
      await storeValue("_lastRowsRefreshTs", now);
      return await DB_GetRows.run();
    } finally {
      this._rowsRefreshInFlight = false;
    }
  },

  uuid() {
    return `${Date.now()}-${Math.random().toString(16).slice(2)}-${Math.random()
      .toString(16)
      .slice(2)}`;
  },

  _safeSize(x) {
    if (!x) return 0;
    if (typeof x.size === "number") return x.size;
    if (typeof x.length === "number") return x.length;
    return 0;
  },

  _sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  },

  // Verify the object exists in S3 using presigned getUrl
  // NOTE: returns:
  //   true  => verified (200/206)
  //   false => verified as missing/bad (non-200/206 response)
  //   null  => could not verify (CORS/network blocked) - do NOT fail upload on this
  async _verifyUploaded(getUrl) {
    if (!getUrl || typeof getUrl !== "string") return null;

    try {
      const res = await fetch(getUrl, {
        method: "GET",
        headers: { Range: "bytes=0-0" },
        cache: "no-store",
      });
      if (res.status === 200 || res.status === 206) return true;
      return false;
    } catch (e) {
      return null;
    }
  },

  // Small retry helper for transient network hiccups
  async _fetchWithRetry(url, options, retries = 1) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, options);
        return res;
      } catch (e) {
        lastErr = e;
        if (attempt === retries) throw lastErr;
        await this._sleep(400 + attempt * 700);
      }
    }
    throw lastErr;
  },

  _isFailedToFetchError(e) {
    const msg = String(e?.message || e || "").toLowerCase();
    return (
      msg.includes("failed to fetch") ||
      msg.includes("load failed") ||
      msg.includes("networkerror") ||
      msg.includes("typeerror")
    );
  },

  _corsGuidance(postUrl) {
    const origin =
      typeof window !== "undefined" && window?.location?.origin
        ? window.location.origin
        : "(your Appsmith origin)";

    return (
      `Failed to fetch while POSTing to S3.\n\n` +
      `This is almost always a browser CORS block (or a network policy block).\n\n` +
      `Target: ${postUrl}\n` +
      `Origin: ${origin}\n\n` +
      `Fix: Configure S3 bucket CORS to allow POST from your Appsmith origin and allow headers (*).\n` +
      `If you cannot change CORS, you must revert to a server-side upload path.`
    );
  },

  // -----------------------------
  // FIXED: Blob URL reconstruction for Appsmith "blob:<uuid>?type=Binary"
  // -----------------------------
  _blobUrlVariants(u) {
    if (typeof u !== "string" || !u.startsWith("blob:")) return [];

    // If it's already a proper blob URL with origin, nothing to reconstruct
    if (u.startsWith("blob:http://") || u.startsWith("blob:https://")) return [];
    if (u.startsWith("blob:null/")) return [];

    const origin =
      typeof window !== "undefined" && window?.location?.origin
        ? window.location.origin
        : "";
    if (!origin) return [];

    // Remove "blob:"
    const rest = u.slice(5);

    // Strip query (Appsmith adds "?type=Binary" sometimes; that breaks reconstruction)
    const qIdx = rest.indexOf("?");
    const pathPart = (qIdx >= 0 ? rest.slice(0, qIdx) : rest).replace(/^\/+/, "");
    const queryPart = qIdx >= 0 ? rest.slice(qIdx) : ""; // keep if you want to try it

    if (!pathPart) return [];

    // Most browsers will only accept the canonical form without query.
    // We still try with query as a secondary fallback.
    return [
      `blob:${origin}/${pathPart}`,
      queryPart ? `blob:${origin}/${pathPart}${queryPart}` : null,
    ].filter(Boolean);
  },

  // -----------------------------
  // Client-Side Image Conversion (Canvas API)
  // -----------------------------
  async convertToPng(fileObj) {
    if (!fileObj) throw new Error("convertToPng: fileObj is null/undefined.");

    const workingBlob = await this.fileObjToBlob(fileObj);
    if (!(workingBlob instanceof Blob)) {
      throw new Error("convertToPng: fileObjToBlob did not return a Blob.");
    }

    let bitmap;
    try {
      if (typeof createImageBitmap === "function") {
        bitmap = await createImageBitmap(workingBlob);
      } else {
        throw new Error("createImageBitmap not supported");
      }
    } catch (e) {
      console.warn("createImageBitmap failed, trying Image tag fallback...", e);
      try {
        bitmap = await this._loadImageTag(workingBlob);
      } catch (e2) {
        console.error("All conversions failed.", e2);
        return workingBlob;
      }
    }

    return await this._drawToCanvas(bitmap);
  },

  _loadImageTag(blob) {
    return new Promise((resolve, reject) => {
      if (!(blob instanceof Blob))
        return reject(new Error("_loadImageTag expects a Blob."));
      const img = new Image();
      const url = URL.createObjectURL(blob);
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Image tag load failed"));
      };
      img.src = url;
    });
  },

  async _drawToCanvas(imageSource) {
    const width = imageSource.width;
    const height = imageSource.height;

    let canvas;
    if (typeof OffscreenCanvas !== "undefined") {
      canvas = new OffscreenCanvas(width, height);
    } else {
      canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
    }

    const ctx = canvas.getContext("2d");
    ctx.drawImage(imageSource, 0, 0);

    if (canvas.convertToBlob) {
      const b = await canvas.convertToBlob({ type: "image/png" });
      if (!b) throw new Error("Canvas convertToBlob returned null.");
      return b;
    } else if (canvas.toBlob) {
      return await new Promise((resolve, reject) => {
        canvas.toBlob((b) => {
          if (!b) return reject(new Error("Canvas toBlob returned null."));
          resolve(b);
        }, "image/png");
      });
    } else {
      throw new Error("Canvas export to blob not supported");
    }
  },

  safeParseAssets(v) {
    if (!v) return [];
    if (Array.isArray(v)) return v;
    try {
      return JSON.parse(v);
    } catch {
      return [];
    }
  },

  rows() {
    return (DB_GetRows.data || []).map((r) => ({
      ...r,
      assets: this.safeParseAssets(r.assets),
    }));
  },

  // -----------------------------
  // Robust response parsing (NO recursion)
  // -----------------------------
  _tryParseJsonString(x) {
    if (typeof x !== "string") return x;
    try {
      return JSON.parse(x);
    } catch {
      return x;
    }
  },

  _unwrapResponse(x) {
    let cur = x;
    for (let i = 0; i < 6; i++) {
      if (cur == null) break;

      if (
        Array.isArray(cur) &&
        cur.length === 1 &&
        cur[0] &&
        typeof cur[0] === "object" &&
        "body" in cur[0] &&
        ("status" in cur[0] || "headers" in cur[0])
      ) {
        cur = cur[0].body;
        continue;
      }

      if (
        cur &&
        typeof cur === "object" &&
        !Array.isArray(cur) &&
        "body" in cur &&
        ("status" in cur || "headers" in cur)
      ) {
        cur = cur.body;
        continue;
      }

      if (typeof cur === "string") {
        const parsed = this._tryParseJsonString(cur);
        if (parsed !== cur) {
          cur = parsed;
          continue;
        }
      }

      break;
    }
    return cur;
  },

  _ensureLabelValueArray(arr) {
    if (!Array.isArray(arr)) return [];

    const looksLikeOptions = arr.every(
      (it) => it && typeof it === "object" && "label" in it && "value" in it
    );
    if (looksLikeOptions) return arr;

    const looksLikeFb = arr.every(
      (it) => it && typeof it === "object" && "id" in it && "name" in it
    );
    if (looksLikeFb) {
      return arr
        .map((x) => ({
          label: String(x.name || "").trim(),
          value: String(x.id || "").trim(),
        }))
        .filter((x) => x.label && x.value);
    }

    return [];
  },

  _extractOptionsFromAny(res) {
    const unwrapped = this._unwrapResponse(res);

    if (Array.isArray(unwrapped)) {
      return this._ensureLabelValueArray(unwrapped);
    }

    if (unwrapped && typeof unwrapped === "object") {
      if ("options" in unwrapped) {
        const o = this._unwrapResponse(unwrapped.options);
        if (Array.isArray(o)) return this._ensureLabelValueArray(o);
        if (o && typeof o === "object") return this._ensureLabelValueArray([o]);
        return [];
      }

      if (Array.isArray(unwrapped.data)) {
        return this._ensureLabelValueArray(unwrapped.data);
      }
    }

    return [];
  },

  // -----------------------------
  // Lookup via Make (campaigns/adsets)
  // -----------------------------
  async fetchCampaignOptions(adAccountId) {
    const res = await API_MetaLookup.run({
      action: "campaigns",
      ad_account_id: adAccountId,
      campaign_id: null,
    });
    return this._extractOptionsFromAny(res);
  },

  async fetchAdsetOptions(adAccountId, campaignId) {
    const res = await API_MetaLookup.run({
      action: "adsets",
      ad_account_id: adAccountId,
      campaign_id: campaignId,
    });
    return this._extractOptionsFromAny(res);
  },

  async onAdAccountChanged() {
    await storeValue("campaignOptions", []);
    await storeValue("adsetOptions", []);

    const adAccountId = ddAdAccount.selectedOptionValue;
    if (!adAccountId) return;

    try {
      const campaigns = await this.fetchCampaignOptions(adAccountId);
      await storeValue("campaignOptions", campaigns);
    } catch (e) {
      console.log("Campaign lookup failed:", e);
      showAlert("Failed to load campaigns (check Make scenario).", "error");
    }
  },

  async onCampaignPickChanged() {
    await storeValue("adsetOptions", []);

    const adAccountId = ddAdAccount.selectedOptionValue;
    const campaignPick = ddCampaignPick.selectedOptionValue;

    if (!adAccountId) return;
    if (!campaignPick || campaignPick === "NEW") return;

    try {
      const adsets = await this.fetchAdsetOptions(adAccountId, campaignPick);
      await storeValue("adsetOptions", adsets);
    } catch (e) {
      console.log("Adset lookup failed:", e);
      showAlert("Failed to load ad sets (check Make scenario).", "error");
    }
  },

  // -----------------------------
  // Row CRUD
  // -----------------------------
  async createRow() {
    const row_id = this.uuid();
    const defaultUrl =
      DB_GetDestinationVersions.data?.[0]?.url || "https://example.com";

    await DB_InsertRow.run({
      row_id,
      owner_email: appsmith.user.email,
      ad_account_id: "",
      campaign_mode: "NEW",
      campaign_id: null,
      campaign_comment: "",

      adset_mode: "NEW",
      adset_id: null,
      adset_comment: "",

      country: "US",
      destination_url: defaultUrl,

      primary_text: "",
      headline: "",

      cta: "LEARN_MORE",
      asset_policy: "MIXED",
      assets: "[]",
      status: "DRAFT",
    });

    await this.refreshRowsDebounced(true);
    showAlert("Row created", "success");
  },

  async saveSelectedRowFromModal() {
    const row = tblAdsets.selectedRow;
    if (!row?.row_id) throw new Error("Select a row first.");

    const assetsArr = row.assets || [];
    const adAccountId = ddAdAccount.selectedOptionValue;

    const campaignPick = ddCampaignPick.selectedOptionValue;
    const campaign_mode = campaignPick === "NEW" ? "NEW" : "EXISTING";
    const campaign_id = campaignPick === "NEW" ? null : campaignPick;

    const adsetPick = ddAdsetPick.selectedOptionValue;
    const adset_mode =
      campaignPick === "NEW" ? "NEW" : adsetPick === "NEW" ? "NEW" : "EXISTING";
    const adset_id = adset_mode === "EXISTING" ? adsetPick : null;

    await DB_UpdateRow.run({
      row_id: row.row_id,

      ad_account_id: adAccountId,

      campaign_mode,
      campaign_id,
      campaign_comment: row.campaign_comment || "",

      adset_mode,
      adset_id,
      adset_comment: row.adset_comment || "",

      country: ddCountry.selectedOptionValue || "US",
      destination_url: ddDestinationUrl.selectedOptionValue,

      primary_text: Input1?.text || "",
      headline: taHeadline?.text || "",

      cta: ddCta.selectedOptionValue,
      asset_policy: ddAssetPolicy.selectedOptionValue,

      fb_config_key: row.fb_config_key, // Persist config key

      assets: JSON.stringify(assetsArr),

      status: row.status || "DRAFT",
      error: null,
    });

    await this.refreshRowsDebounced(true);
    closeModal("mdlEditRow");
    showAlert("Row saved", "success");
  },

  async deleteSelectedRows() {
    const rows =
      tblAdsets.selectedRows && tblAdsets.selectedRows.length
        ? tblAdsets.selectedRows
        : tblAdsets.selectedRow?.row_id
          ? [tblAdsets.selectedRow]
          : [];

    if (!rows.length) throw new Error("Select row(s) first.");

    const running = rows.filter(
      (r) => String(r.status || "").toUpperCase() === "RUNNING"
    );
    if (running.length) throw new Error("Cannot delete RUNNING row(s).");

    for (const r of rows) {
      await DB_DeleteRow.run({ row_id: r.row_id });
    }

    await this.refreshRowsDebounced(true);
    closeModal("mdlDeleteRowConfirm");
    showAlert(`Deleted ${rows.length} row(s)`, "success");
  },

  // -----------------------------
  // Upload assets via Lambda presign + direct-to-S3 fetch(FormData)
  // -----------------------------
  getMime(fileObj) {
    return (
      fileObj?.type ||
      fileObj?.mime ||
      fileObj?.mimeType ||
      "application/octet-stream"
    );
  },

  getFilename(fileObj) {
    return fileObj?.name || fileObj?.filename || "file.bin";
  },

  getBase64FromFileObj(fileObj) {
    const pickString = (v) => (typeof v === "string" && v.length > 0 ? v : null);

    const directCandidates = [
      fileObj?.base64,
      fileObj?.content,
      fileObj?.fileData,
      fileObj?.encoded,
      fileObj?.data,
    ]
      .map(pickString)
      .filter(Boolean);

    for (const s of directCandidates) return s;

    const nested =
      pickString(fileObj?.data?.base64) ||
      pickString(fileObj?.data?.data) ||
      pickString(fileObj?.data?.content);

    if (nested) return nested;

    return null;
  },

  inferKind(mime) {
    return (mime || "").startsWith("video/") ? "VIDEO" : "IMAGE";
  },

  b64ToBlob(base64Data, contentType) {
    if (typeof base64Data !== "string" || base64Data.length === 0) {
      throw new Error("File content is missing. Ensure fpAssets Data format is Base64.");
    }

    if (base64Data.startsWith("blob:")) {
      throw new Error("File data is a blob reference, not base64.");
    }

    let cleaned = base64Data;
    const commaIdx = cleaned.indexOf(",");
    if (commaIdx !== -1 && cleaned.slice(0, commaIdx).toLowerCase().includes("base64")) {
      cleaned = cleaned.slice(commaIdx + 1);
    }

    cleaned = cleaned.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const mod = cleaned.length % 4;
    if (mod === 2) cleaned += "==";
    else if (mod === 3) cleaned += "=";
    else if (mod === 1) throw new Error("Base64 decode failed: invalid length.");
    if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) throw new Error("Base64 decode failed: invalid characters.");

    const byteChars = atob(cleaned);
    const bytes = new Uint8Array(byteChars.length);
    for (let i = 0; i < byteChars.length; i++) bytes[i] = byteChars.charCodeAt(i);
    return new Blob([bytes], { type: contentType || "application/octet-stream" });
  },

  async fileObjToBlob(fileObj) {
    if (!fileObj) throw new Error("fileObjToBlob: fileObj is null/undefined.");

    const mime = this.getMime(fileObj);

    // 1) Prefer real Blob/File if present
    const candidates = [
      fileObj,
      fileObj?.rawFile,
      fileObj?.file,
      fileObj?.originalFileObj,
      fileObj?.data?.rawFile,
      fileObj?.data?.file,
      fileObj?.data?.originalFileObj,
    ];
    for (const c of candidates) {
      if (typeof Blob !== "undefined" && c instanceof Blob) {
        if (mime && c.type && c.type !== mime) return c.slice(0, c.size, mime);
        return c;
      }
    }

    // 2) ArrayBuffer
    const d = fileObj?.data;
    if (d instanceof ArrayBuffer) return new Blob([d], { type: mime });
    if (ArrayBuffer.isView(d)) return new Blob([d], { type: mime });

    // 3) URL (blob/http/https)
    const url =
      (typeof fileObj?.url === "string" && fileObj.url) ||
      (typeof fileObj?.data?.url === "string" && fileObj.data.url) ||
      (typeof d === "string" && d);

    if (typeof url === "string") {
      const isHttp = url.startsWith("http://") || url.startsWith("https://");
      const isBlob = url.startsWith("blob:");

      if (isHttp || isBlob) {
        // Try original + reconstructed variants (handles blob:<uuid>?type=Binary)
        const toTry = [url, ...this._blobUrlVariants(url)];
        let lastErr = null;

        for (const u of toTry) {
          try {
            const res = await fetch(u, { cache: "no-store" });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const b = await res.blob();
            return mime && b.type !== mime ? b.slice(0, b.size, mime) : b;
          } catch (e) {
            lastErr = e;
          }
        }

        throw new Error(
          `fileObjToBlob: Failed to retrieve file bytes from URL.\n` +
          `url=${url}\n` +
          `error=${String(lastErr?.message || lastErr)}\n\n` +
          `Your FilePicker is providing a shortened blob URL (blob:<uuid>) which the browser cannot fetch.\n` +
          `This JS now tries to reconstruct it as blob:<origin>/<uuid>. If it still fails, Appsmith is not exposing the file bytes to the client.\n` +
          `In that case: change fpAssets "Data format" to a mode that provides a real File/Blob object (rawFile/file) rather than only a blob string.`
        );
      }
    }

    // 4) Base64 / raw string
    const dataString = this.getBase64FromFileObj(fileObj);
    if (!dataString) throw new Error("fileObjToBlob: no data/base64/url available.");

    try {
      return this.b64ToBlob(dataString, mime);
    } catch (e) {
      if (typeof dataString === "string") {
        const len = dataString.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) bytes[i] = dataString.charCodeAt(i) & 0xff;
        return new Blob([bytes], { type: mime || "application/octet-stream" });
      }
      throw e;
    }
  },

  async presignPost(fileObj, nameOverride = null) {
    const filename = nameOverride || this.getFilename(fileObj);
    const contentType =
      fileObj instanceof Blob
        ? (fileObj.type || "application/octet-stream")
        : this.getMime(fileObj);

    const res = await API_Presign.run({
      mode: "post",
      filename,
      contentType,
      key: null,
    });

    const unwrapped = this._unwrapResponse(res);
    const parsed = this._tryParseJsonString(unwrapped);
    return typeof parsed === "string" ? this._tryParseJsonString(parsed) : parsed;
  },

  // Upload via fetch(FormData) to S3 presigned POST
  async uploadViaFetch(signed, fileBlob, fileName = null, fileMime = null) {
    if (!(fileBlob instanceof Blob)) throw new Error("uploadViaFetch: fileBlob is not a Blob.");

    const formData = new FormData();

    const fields = typeof signed.fields === "string" ? JSON.parse(signed.fields) : signed.fields;
    if (!fields || typeof fields !== "object") throw new Error("uploadViaFetch: signed.fields is not an object.");

    for (const [key, val] of Object.entries(fields)) {
      if (val === undefined || val === null) continue;
      formData.append(key, typeof val === "string" ? val : String(val));
    }

    const ct = fileMime || fileBlob.type || "application/octet-stream";
    let part = fileBlob;

    if (typeof File === "function" && fileName) {
      part = new File([fileBlob], fileName, { type: ct });
    } else if (ct && fileBlob.type !== ct) {
      part = fileBlob.slice(0, fileBlob.size, ct);
    }

    formData.append("file", part);

    let res;
    try {
      res = await this._fetchWithRetry(
        signed.postUrl,
        {
          method: "POST",
          body: formData,
          mode: "cors",
          credentials: "omit",
          cache: "no-store",
        },
        1
      );
    } catch (e) {
      if (this._isFailedToFetchError(e)) throw new Error(this._corsGuidance(signed.postUrl));
      throw e;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S3 POST failed: ${res.status} ${text}`);
    }
  },

  async uploadViaPresignedPost(signed, fileObj, fileIndex) {
    if (!signed?.postUrl || !signed?.fields || !signed?.key) {
      throw new Error("uploadViaPresignedPost: signed missing postUrl/fields/key.");
    }
    if (!fileObj) {
      throw new Error(`uploadViaPresignedPost: fileObj is null (index=${fileIndex}).`);
    }

    const filename = this.getFilename(fileObj);
    const mime = this.getMime(fileObj);

    const blob = await this.fileObjToBlob(fileObj);
    if (!(blob instanceof Blob)) throw new Error("uploadViaPresignedPost: fileObjToBlob did not return Blob.");

    const uploadBlob = mime && blob.type !== mime ? blob.slice(0, blob.size, mime) : blob;

    await this.uploadViaFetch(signed, uploadBlob, filename, mime);

    if (signed?.getUrl) {
      const ok = await this._verifyUploaded(signed.getUrl);
      if (ok === false) throw new Error("Upload completed but verification returned non-200/206.");
      if (ok === null) console.warn("Verification skipped/blocked (CORS or network). Proceeding.");
    }
  },

  async uploadOne(fileObj, fileIndex) {
    if (!fileObj) throw new Error(`uploadOne: fileObj is null/undefined (index=${fileIndex}).`);

    let filename = this.getFilename(fileObj);
    let mime = this.getMime(fileObj);
    let kind = this.inferKind(mime);

    if (kind === "IMAGE") {
      try {
        const cleanBlob = await this.convertToPng(fileObj);
        if (!(cleanBlob instanceof Blob)) throw new Error("PNG conversion returned non-Blob.");

        filename = filename.replace(/\.[^/.]+$/, "") + ".png";
        mime = "image/png";
        kind = "IMAGE";

        const signed = await this.presignPost(cleanBlob, filename);
        if (!signed?.postUrl || !signed?.fields || !signed?.key) {
          throw new Error("Presign POST response missing postUrl/fields/key.");
        }

        await this.uploadViaFetch(signed, cleanBlob, filename, mime);

        if (signed?.getUrl) {
          const ok = await this._verifyUploaded(signed.getUrl);
          if (ok === false) throw new Error("Image upload verification returned non-200/206.");
          if (ok === null) console.warn("Image verification skipped/blocked (CORS or network).");
        }

        return {
          asset_id: this.uuid(),
          kind,
          filename,
          mime,
          size: this._safeSize(cleanBlob),
          key: signed.key,
          uploaded_at: new Date().toISOString(),
          meta: { ad_id: null, video_id: null, error: null },
        };
      } catch (e) {
        console.warn(`PNG conversion/upload failed for ${filename}, falling back to original file.`, e);
      }
    }

    const signed = await this.presignPost(fileObj, filename);
    if (!signed?.postUrl || !signed?.fields || !signed?.key) {
      throw new Error("Presign POST response missing postUrl/fields/key.");
    }

    await this.uploadViaPresignedPost(signed, fileObj, fileIndex);

    return {
      asset_id: this.uuid(),
      kind,
      filename,
      mime,
      size: this._safeSize(fileObj),
      key: signed.key,
      uploaded_at: new Date().toISOString(),
      meta: { ad_id: null, video_id: null, error: null },
    };
  },

  async deleteS3Key(key) {
    if (!key) throw new Error("Missing key for delete.");

    const res = await API_Presign.run({
      mode: "delete",
      filename: "",
      contentType: "",
      key,
    });

    const unwrapped = this._unwrapResponse(res);
    const parsed = this._tryParseJsonString(unwrapped);
    const obj = typeof parsed === "string" ? this._tryParseJsonString(parsed) : parsed;

    if (obj?.ok === true) return true;
    throw new Error(obj?.error || "S3 delete failed (Lambda mode=delete).");
  },

  async uploadAndAttachToSelectedRow() {
    try {
      const row = tblAdsets.selectedRow;
      if (!row?.row_id) throw new Error("Select a row first.");

      const files = fpAssets.files || [];
      if (!files.length) throw new Error("Pick files first.");

      for (let i = 0; i < files.length; i++) {
        if (!files[i]) throw new Error(`fpAssets.files[${i}] is null. Re-pick the files and try again.`);
      }

      const existing = (() => {
        const a = row.assets;
        if (!a) return [];
        if (Array.isArray(a)) return a;
        try {
          return JSON.parse(a);
        } catch {
          return [];
        }
      })();

      const existingFP = new Set(existing.map((x) => `${x.filename}|${x.size}|${x.mime}|${x.kind}`));

      const toUpload = [];
      const seenFP = new Set();

      const policy = row.asset_policy || "MIXED";
      for (let i = 0; i < files.length; i++) {
        const f = files[i];

        const filename = this.getFilename(f);
        const mime = this.getMime(f);
        const kind = this.inferKind(mime);
        const size = f?.size ?? null;

        if (policy === "IMAGE_ONLY" && kind !== "IMAGE") throw new Error("Row is IMAGE_ONLY but you selected a video.");
        if (policy === "VIDEO_ONLY" && kind !== "VIDEO") throw new Error("Row is VIDEO_ONLY but you selected an image.");

        const fp = `${filename}|${size}|${mime}|${kind}`;
        if (existingFP.has(fp)) continue;
        if (seenFP.has(fp)) continue;
        seenFP.add(fp);

        toUpload.push({ file: f, index: i });
      }

      if (!toUpload.length) {
        resetWidget("fpAssets");
        showAlert("All selected files are already attached.", "info");
        return;
      }

      const uploaded = [];
      for (const item of toUpload) {
        uploaded.push(await this.uploadOne(item.file, item.index));
      }

      const merged = [...existing, ...uploaded];

      await DB_UpdateRow.run({
        row_id: row.row_id,

        ad_account_id: row.ad_account_id,
        campaign_mode: row.campaign_mode,
        campaign_id: row.campaign_id,
        campaign_comment: row.campaign_comment || "",

        adset_mode: row.adset_mode,
        adset_id: row.adset_id,
        adset_comment: row.adset_comment || "",

        country: row.country,
        destination_url: row.destination_url,
        primary_text: row.primary_text,
        headline: row.headline,
        cta: row.cta,

        asset_policy: row.asset_policy || "MIXED",
        fb_config_key: row.fb_config_key,
        assets: JSON.stringify(merged),

        status: row.status,
        error: null,
      });

      await this.refreshRowsDebounced(true);
      resetWidget("fpAssets");
      closeModal("mdlAssets");
      showAlert(`Uploaded & attached ${uploaded.length} file(s)`, "success");
    } catch (e) {
      console.error("[uploadAndAttachToSelectedRow] error:", e);
      showAlert(String(e?.message || e), "error");
      throw e;
    }
  },

  async deleteSelectedAssetsFromRow() {
    const row = tblAdsets.selectedRow;
    if (!row?.row_id) throw new Error("Select a row first.");

    const selected = tblAssetsPreview.selectedRows || [];
    if (!selected.length) throw new Error("Select asset(s) to delete.");

    const existing = (() => {
      const a = row.assets;
      if (!a) return [];
      if (Array.isArray(a)) return a;
      try {
        return JSON.parse(a);
      } catch {
        return [];
      }
    })();

    const keysToDelete = new Set(selected.map((a) => a?.key).filter(Boolean));
    const idsToDelete = new Set(selected.map((a) => a?.asset_id).filter(Boolean));

    const assetsToDelete = existing.filter(
      (a) => (a?.key && keysToDelete.has(a.key)) || (a?.asset_id && idsToDelete.has(a.asset_id))
    );

    if (!assetsToDelete.length) {
      closeModal("mdlDeleteAssetsConfirm");
      showAlert("No matching assets found to delete.", "info");
      return;
    }

    const errors = [];
    for (const a of assetsToDelete) {
      try {
        await this.deleteS3Key(a.key);
      } catch (e) {
        errors.push(`${a.filename || a.key}: ${e?.message || e}`);
      }
    }

    if (errors.length) {
      throw new Error(`Failed to delete ${errors.length} asset(s): ${errors.join(" | ")}`);
    }

    const remaining = existing.filter(
      (a) => !((a?.key && keysToDelete.has(a.key)) || (a?.asset_id && idsToDelete.has(a.asset_id)))
    );

    await DB_UpdateRow.run({
      row_id: row.row_id,

      ad_account_id: row.ad_account_id,
      campaign_mode: row.campaign_mode,
      campaign_id: row.campaign_id,
      campaign_comment: row.campaign_comment || "",

      adset_mode: row.adset_mode,
      adset_id: row.adset_id,
      adset_comment: row.adset_comment || "",

      country: row.country,
      destination_url: row.destination_url,
      primary_text: row.primary_text,
      headline: row.headline,
      cta: row.cta,

      asset_policy: row.asset_policy || "MIXED",
      fb_config_key: row.fb_config_key,
      assets: JSON.stringify(remaining),

      status: row.status,
      error: null,
    });

    await this.refreshRowsDebounced(true);

    closeModal("mdlDeleteAssetsConfirm");
    resetWidget("tblAssetsPreview");

    showAlert(`Deleted ${assetsToDelete.length} asset(s)`, "success");
  },

  // -----------------------------
  // Table Action: Inline Save
  // -----------------------------
  async saveTableInlineEdit(updatedRow) {
    if (!updatedRow?.row_id) throw new Error("Row ID missing.");

    // PRESERVED LOGIC: Handle ALLOW_DELETE status -> DRAFT
    const statusToSave = (updatedRow.status === "ALLOW_DELETE") ? "DRAFT" : updatedRow.status;

    // Handle Asset Parsing (if necessary)
    let assetsStr = updatedRow.assets;
    if (Array.isArray(assetsStr) || typeof assetsStr === 'object') {
      assetsStr = JSON.stringify(assetsStr);
    }
    // If it's already a string, keep it. If null, empty array.
    if (!assetsStr) assetsStr = JSON.stringify([]);

    await DB_UpdateRow.run({
      row_id: updatedRow.row_id,
      ad_account_id: updatedRow.ad_account_id,
      campaign_mode: updatedRow.campaign_mode,
      campaign_id: updatedRow.campaign_id,
      campaign_comment: updatedRow.campaign_comment,
      adset_mode: updatedRow.adset_mode,
      adset_id: updatedRow.adset_id,
      adset_comment: updatedRow.adset_comment,
      country: updatedRow.country,
      destination_url: updatedRow.destination_url,
      primary_text: updatedRow.primary_text,
      headline: updatedRow.headline,
      cta: updatedRow.cta,
      asset_policy: updatedRow.asset_policy,
      assets: assetsStr,
      status: statusToSave, // Use processed status
      fb_config_key: updatedRow.fb_config_key,
      error: updatedRow.error
    });

    await this.refreshRowsDebounced();

    // PRESERVED LOGIC: Custom Alert
    if (updatedRow.status === "ALLOW_DELETE") {
      showAlert("Status set to DRAFT (row can now be deleted).", "success");
    } else {
      showAlert("Row updated successfully", "success");
    }
  },

  // -----------------------------
  // Run payload to Make (builder scenario)
  // -----------------------------
  validateRow(r) {
    const errs = [];
    if (!r.ad_account_id) errs.push("Missing ad_account_id");
    if (!r.country) errs.push("Missing country");
    if (!r.destination_url) errs.push("Missing destination_url");
    if (!r.primary_text) errs.push("Missing primary_text");
    if (!r.headline) errs.push("Missing headline");
    if (!r.cta) errs.push("Missing cta");

    if (r.campaign_mode === "EXISTING" && !r.campaign_id) errs.push("Missing campaign_id");
    if (r.adset_mode === "EXISTING" && !r.adset_id) errs.push("Missing adset_id");

    if (!r.fb_config_key) errs.push("Missing fb_config_key (Select a Config)");

    const assets = r.assets || [];
    if (!assets.length) errs.push("No assets attached");
    if (assets.some((a) => !a.key)) errs.push("Some assets missing S3 key");

    return errs;
  },

  buildPayload(rows) {
    const run_id = `run_${new Date().toISOString()}_${this.uuid()}`;
    const business = String(appsmith?.store?.business || "Doc").trim() || "Doc";

    return {
      run_id,
      business,
      source: "appsmith",
      created_at: new Date().toISOString(),
      rows: rows.map((r) => ({
        business,
        row_id: r.row_id,
        ad_account_id: r.ad_account_id,
        campaign: { mode: r.campaign_mode, id: r.campaign_id || null, comment: r.campaign_comment || "" },
        adset: { mode: r.adset_mode, id: r.adset_id || null, comment: r.adset_comment || "", country: r.country },
        ad: { destination_url: r.destination_url, primary_text: r.primary_text, headline: r.headline, cta: r.cta },
        assets: (r.assets || []).map((a) => ({
          asset_id: a.asset_id,
          kind: a.kind,
          filename: a.filename,
          mime: a.mime,
          size: a.size,
          key: a.key,
        })),
        fb_config_key: r.fb_config_key || null // Pass to Make
      })),
    };
  },

  async runSelected() {
    const curBiz = String(appsmith?.store?.business || "").trim();
    if (!curBiz) {
      if (typeof appsmith_store_business?.initBusiness === "function") {
        await appsmith_store_business.initBusiness();
      }
      const afterBiz = String(appsmith?.store?.business || "").trim();
      if (!afterBiz) await storeValue("business", "Doc");
    }

    const rows = tblAdsets.selectedRows || [];
    if (!rows.length) throw new Error("Select rows first.");

    const problems = rows
      .map((r) => ({ row_id: r.row_id, errors: this.validateRow(r) }))
      .filter((x) => x.errors.length);

    if (problems.length) {
      console.log("Validation errors:", problems);
      throw new Error(`Validation failed for ${problems.length} row(s). See console.`);
    }

    const payload = this.buildPayload(rows);

    for (const r of rows) {
      await DB_SetRunState.run({
        row_id: r.row_id,
        status: "RUNNING",
        last_run_id: payload.run_id,
        error: null,
      });
    }

    await API_MakeWebhook.run({ payload });
    await this.refreshRowsDebounced(true);
    await API_MakeWebhook.run({ payload });
    await this.refreshRowsDebounced(true);
    showAlert(`Run submitted: ${payload.run_id}`, "success");
  },

  // -----------------------------
  // Config Batch Manager (Stable Schema & Local Staging)
  // -----------------------------

  // 1. Data Source for Table (Normalization)
  getConfigsTableData() {
    // Prefer local edits (store), fallback to API data
    const raw = appsmith.store.local_configs || API_GetFullConfigs.data;

    // Normalization Logic (Robust handling of array/wrappers)
    const rows = (() => {
      if (!raw) return [];
      if (Array.isArray(raw)) return raw;
      if (typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) return parsed;
        } catch { return []; }
      }
      return [];
    })();

    // Stable Schema Keys
    const preferredKeys = [
      "key", "default_status", "default_daily_budget",
      "device", "optimization_goal", "bid_strategy", "bid_control", "business"
    ];

    // Ensure every row has these keys (defaults to null/empty)
    return rows.map(r => {
      const out = {};
      preferredKeys.forEach(k => {
        let val = r[k] !== undefined ? r[k] : null;

        // Currency Conversion (READ): Cents -> Dollars
        // If we are reading raw API data (which is likely if local_configs matches API data physically, or fallback),
        // We need to decide if this is already converted.
        // STRATEGY: 
        // 1. `local_configs` should ALWAYS store Dollars.
        // 2. `API` data is Cents.
        // 3. Since this function blends them, we assume `local_configs` is trusted. 
        //    If we fall back to API, we convert.

        if (k === "default_daily_budget" && !appsmith.store.local_configs) {
          // Fallback case: reading from API directly
          val = val ? (Number(val) / 100) : val;
        }

        // Auto-populate Business if missing (Aggressive Fallback)
        if (k === "business" && !val) {
          val = appsmith.store.business || "Doc";
        }

        out[k] = val;
      });
      // Merge with original to keep IDs or extra fields if any
      return { ...r, ...out };
    });
  },

  // 2. Initialize (Run on Modal Open)
  async initConfigManager() {
    try {
      await API_GetFullConfigs.run();

      // Convert API (Cents) -> Store (Dollars) on Init
      const rawArgs = API_GetFullConfigs.data || [];
      const processed = rawArgs.map(r => ({
        ...r,
        default_daily_budget: r.default_daily_budget ? (Number(r.default_daily_budget) / 100) : r.default_daily_budget
      }));

      // Copy processed data to Local Store
      await storeValue('local_configs', processed);
    } catch (e) {
      console.error("Init Configs Failed", e);
    }
  },

  // 3. On Row Save (Inline Edit)
  async saveConfigRow(updatedRow) {
    const current = this.getConfigsTableData();
    // Update by matching Key (assuming Key is unique/PK)
    const updatedList = current.map(r => r.key === updatedRow.key ? updatedRow : r);
    await storeValue('local_configs', updatedList);
    showAlert('Row updated locally', 'success');
  },

  // 4. Add New Config (From Inputs)
  async addConfigRow(newConfigObj) {
    const key = String(newConfigObj.key || "").trim();
    if (!key) throw new Error("Key Name is required.");
    if (/\s/.test(key)) throw new Error("Key Name must not contain spaces.");

    const current = this.getConfigsTableData();

    // Check Uniqueness
    if (current.some(r => r.key === key)) {
      throw new Error(`Key "${key}" already exists. keys must be unique.`);
    }

    // Prepend or Append
    const updatedList = [...current, { ...newConfigObj, key }];
    await storeValue('local_configs', updatedList);
    showAlert('Config added to list', 'success');
  },

  // 5. Submit All (Batch Save)
  async submitBatchConfigs() {
    try {
      const uiData = this.getConfigsTableData();

      // Currency Conversion (WRITE): Dollars -> Cents
      // AND Ensure Business is Set
      const payloadData = uiData.map(r => ({
        ...r,
        default_daily_budget: r.default_daily_budget ? Math.round(Number(r.default_daily_budget) * 100) : r.default_daily_budget,
        business: r.business || appsmith.store.business || "Doc"
      }));

      const payload = { configs: payloadData };
      await API_BulkUpsertConfigs.run({ payload });

      showAlert('All configs saved successfully!', 'success');
      closeModal('mdlCreateConfig');

      // Refresh the main dropdown list
      await API_GetConfigs.run();
      // Clear local store to free memory
      await storeValue('local_configs', null);
    } catch (e) {
      showAlert(`Save failed: ${e.message}`, 'error');
    }
  },

};