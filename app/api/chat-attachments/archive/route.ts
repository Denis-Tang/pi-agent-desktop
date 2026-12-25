import { ChatArchiveUploadError, stageChatAttachmentArchive } from "@/lib/chat-attachment-archive";
import { isLocalRequest } from "@/lib/remote-access";
import { isApiRequestAllowed } from "@/lib/request-security";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!isLocalRequest(request) || !isApiRequestAllowed(request)) {
    return Response.json({ error: "Attachments can only be uploaded from this computer" }, { status: 403 });
  }
  try {
    const path = await stageChatAttachmentArchive(request);
    return Response.json({ path }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof ChatArchiveUploadError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    if (request.signal.aborted) {
      return Response.json({ error: "Attachment upload was interrupted" }, { status: 400 });
    }
    return Response.json({ error: "Could not save attachment" }, { status: 500 });
  }
}
