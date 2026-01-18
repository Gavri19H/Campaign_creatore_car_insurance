export default {
  async run() {
    // 1) Ask Lambda for presigned POST
    const presign = await API_Presign.run({
      mode: "post",
      filename: fpAssets.files[0].name,
      contentType: fpAssets.files[0].type,
      key: null
    });

    // Unwrap if Lambda returns { body: "..." }
    const p = (presign?.body && typeof presign.body === "string") ? JSON.parse(presign.body) : presign;

    // 2) Upload using multipart API
    return await API_S3PostPresigned.run({
      postUrl: p.postUrl,
      fields: p.fields,
      fileIndex: 0
    });
  }
};