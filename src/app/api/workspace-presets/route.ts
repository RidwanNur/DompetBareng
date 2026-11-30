import { getPresetsFromRequest, mutatePresetsFromRequest, presetFailure, presetResponse } from "@/lib/workspace-presets";

export async function GET(request: Request) {
  try {
    return presetResponse({ presets: await getPresetsFromRequest(request) });
  } catch (error) {
    return presetFailure(error);
  }
}

export async function POST(request: Request) {
  try {
    return presetResponse(await mutatePresetsFromRequest(request));
  } catch (error) {
    return presetFailure(error);
  }
}
