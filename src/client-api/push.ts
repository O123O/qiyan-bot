import { readFileSync } from "node:fs";
import { JWT } from "google-auth-library";
import { z } from "zod";

export interface PushSender {
  send(fid: string, event: string): Promise<"sent" | "invalid" | "failed">;
}
const account = z.object({
  type: z.literal("service_account"),
  project_id: z.string().regex(/^[a-z][a-z0-9-]{4,29}$/),
  client_email: z.email(),
  private_key: z.string().min(1),
});

// Keep the serializer separate from conversation events. Neither the server origin nor any
// conversation metadata, bearer credentials or chat content belongs in Google's request.
export function pushPayload(fid: string, event: string) {
  return { message: { fid, data: { event }, android: { priority: "high", ttl: "300s" } } };
}
export function pushEndpoint(senderProject: string, targetProject?: string) {
  const project = account.shape.project_id.parse(targetProject ?? senderProject);
  return "https://fcm.googleapis.com/v1/projects/" + project + "/messages:send";
}
export function firebaseSender(file: string, targetProject?: string): PushSender {
  const key = account.parse(JSON.parse(readFileSync(file, "utf8")));
  const auth = new JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  const url = pushEndpoint(key.project_id, targetProject);
  return {
    async send(fid, event) {
      const { token } = await auth.getAccessToken();
      if (!token) return "failed";
      const response = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(pushPayload(fid, event)),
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
