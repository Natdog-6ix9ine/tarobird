import { isCredentialStylePath } from "./credential-files.js";

const documentExtension = /\.(?:txt|md|markdown|log|json|csv|tsv|pdf|docx|pptx|xlsx|odt|ods|odp|png|jpe?g|gif|webp|bmp|avif|heic|tiff?|mp[34]|m4[av]|mov|webm|wav|ogg|flac|zip)$/i;
const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;

export function safeGeneratedSegment(name: string): boolean {
  return !!name && !/^[. ]|[. ]$|[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name)
    && !reserved.test(name) && !/\.(?:app|bundle|framework|plugin|pkg|workflow|action|prefpane)$/i.test(name);
}

export function safeGeneratedFile(relative: string): boolean {
  return relative.length <= 4096 && relative.split("/").every(safeGeneratedSegment)
    && !isCredentialStylePath(relative) && documentExtension.test(relative);
}
