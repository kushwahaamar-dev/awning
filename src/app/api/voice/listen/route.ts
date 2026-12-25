import { connection } from "next/server";
import { limit, MAX_AUDIO_BYTES } from "@/lib/api/limit";
import { fail } from "@/lib/api/respond";
import { transcribe, voiceEnabled } from "@/lib/voice";

export async function GET() {
  // Read the key when asked, not when the app was built.
  await connection();
  return Response.json({ enabled: voiceEnabled() });
}

/** Takes a recording as multipart form data (field "audio") and returns what was said. */
export async function POST(request: Request) {
  if (!voiceEnabled()) return Response.json({ error: "Voice is not configured. Set ELEVENLABS_API_KEY." }, { status: 503 });
  // Said before the recording is read when the request says how big it is, and again once it has been, for one that doesn't.
  const tooLong = () => Response.json({ error: "That recording is too long. Try a shorter one." }, { status: 413 });
  if (Number(request.headers.get("content-length")) > MAX_AUDIO_BYTES) return tooLong();
  try {
    const audio = (await request.formData()).get("audio");
    if (!(audio instanceof Blob)) return Response.json({ error: "audio is required" }, { status: 400 });
    if (audio.size > MAX_AUDIO_BYTES) return tooLong();
    const refused = limit(request, "listen");
    if (refused) return refused;
    return Response.json({ text: await transcribe(audio) });
  } catch (error) {
    return fail(error);
  }
}
