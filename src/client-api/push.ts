import { createCipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { JWT } from "google-auth-library";
import { z } from "zod";

export interface PushSender {
  readonly android?: ReturnType<typeof androidConfig>;
  send(fid: string, event: string, box?: string, route?: string): Promise<"sent" | "invalid" | "failed">;
}
const account = z.object({
  type: z.literal("service_account"),
  project_id: z.string().regex(/^[a-z][a-z0-9-]{4,29}$/),
  client_email: z.email(),
  private_key: z.string().min(1),
});

// Read the Android client file separately from the server credential. Never forward
// the file itself, OAuth clients, other applications, or arbitrary Firebase fields.
export function androidConfig(input: unknown, targetProject?: string) {
  const file = z
    .object({
      type: z.never().optional(),
      private_key: z.never().optional(),
      project_info: z.object({
        project_id: account.shape.project_id,
        project_number: z.string().regex(/^[0-9]{1,20}$/),
      }),
      client: z.array(z.unknown()),
    })
    .parse(input);
  const { project_id: projectId, project_number: senderId } = file.project_info;
  if (targetProject !== undefined && projectId !== targetProject) throw new Error("Firebase project mismatch");
  const schema = z.object({
    client_info: z.object({
      android_client_info: z.object({ package_name: z.literal("dev.qiyan.app") }),
      mobilesdk_app_id: z.string().regex(/^1:[0-9]{1,20}:android:[0-9a-f]{1,64}$/i),
    }),
    api_key: z.array(z.object({ current_key: z.string().regex(/^A[\w-]{38}$/) })).nonempty(),
  });
  const matches = file.client.flatMap((entry) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  const client = matches[0];
  if (matches.length !== 1 || !client || client.client_info.mobilesdk_app_id.split(":")[1] !== senderId)
    throw new Error("Missing or mismatched Android app");
  return { projectId, senderId, appId: client.client_info.mobilesdk_app_id, apiKey: client.api_key[0]!.current_key };
}

// Only the recipient device receives this key via the authenticated private connection.
// Bind ciphertext to the pairing and event. Pad the JSON to hide reply length from FCM.
export function sealAlert(
  secret: string,
  device: string,
  event: string,
  detail: { key: string; mappingId: string; kind: string; preview?: string },
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(secret, "base64url"), iv);
  cipher.setAAD(Buffer.from(["qiyan-alert-v1", device, event].join("\n")));
  let json = Buffer.from(JSON.stringify(detail));
  if (json.length > 1152 && detail.preview) {
    const { preview, ...route } = detail;
    json = Buffer.from(JSON.stringify(route));
  }
  if (json.length > 1152) return;
  const body = Buffer.alloc(1152, 32);
  json.copy(body);
  return Buffer.concat([iv, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

// Keep the serializer separate from conversation events. Neither the server origin nor any
// conversation metadata, bearer credentials or chat content belongs in Google's request.
export function pushPayload(fid: string, event: string, box?: string, route?: string) {
  return {
    message: {
      fid,
      data: { event, ...(box ? { box } : {}), ...(route ? { route } : {}) },
      android: { priority: "high", ttl: "300s" },
    },
  };
}
export function pushEndpoint(senderProject: string, targetProject?: string) {
  const project = account.shape.project_id.parse(targetProject ?? senderProject);
  return "https://fcm.googleapis.com/v1/projects/" + project + "/messages:send";
}
export function firebaseSender(file: string, targetProject?: string, androidFile?: string): PushSender {
  const key = account.parse(JSON.parse(readFileSync(file, "utf8")));
  const auth = new JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  const android = androidFile ? androidConfig(JSON.parse(readFileSync(androidFile, "utf8")), targetProject) : undefined;
  const url = pushEndpoint(key.project_id, android?.projectId ?? targetProject);
  return {
    ...(android ? { android } : {}),
    async send(fid, event, box, route) {
      const { token } = await auth.getAccessToken();
      if (!token) return "failed";
      const response = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(pushPayload(fid, event, box, route)),
      });
      if (response.ok) {
        await response.body?.cancel();
        return "sent";
      }
      const result = (await response.json()) as { error?: { details?: { errorCode?: string }[] } };
      return result.error?.details?.some((d) => d.errorCode === "UNREGISTERED") ? "invalid" : "failed";
    },
  };
}
