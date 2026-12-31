import { dirname, extname, resolve } from "node:path";
import { html, parse, type DefaultTreeAdapterTypes, type Token } from "parse5";
import { CodedError } from "@mono-agent/contracts";

interface LocalFile {
  readonly path: string;
  readonly identity: string;
  readonly mediaType: string;
  readonly bytes: Buffer;
}

interface LocalReference {
  readonly kind: "script" | "style" | "media" | "frame";
  readonly path: string;
  readonly range: Token.Location;
  readonly attribute: Token.Location;
  readonly name: string;
  readonly startTag?: Token.Location;
  readonly endTag?: Token.Location;
  readonly deferAttribute?: Token.Location;
  readonly styleAttributes?: string;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The caller owns authorization and reads; the parser only locates authored text. */
export async function embedLocalFiles(
  root: LocalFile,
  readLocal: (absolutePath: string) => Promise<LocalFile | undefined>,
  maxBytes: number,
): Promise<Buffer> {
  const stack = new Set([root.identity]);
  const page = decode(root.bytes);
  return page === undefined ? root.bytes : Buffer.from(await embed(page, root.path), "utf8");

  async function embed(page: string, pagePath: string): Promise<string> {
    const { references, documentEnd } = findReferences(page);
    const pieces: string[] = [];
    const deferred: string[] = [];
    let deferredIndex: number | undefined;
    let end = page.length;
    let bytes = 0;
    const append = (piece: string, destination = pieces) => {
      bytes += Buffer.byteLength(piece, "utf8");
      // Each piece is already final. A nested page can only grow when escaped.
      if (bytes > maxBytes) {
        throw new CodedError("artifact_too_large", `Generated files may not exceed ${maxBytes} bytes.`);
      }
      destination.push(piece);
    };
    const appendSource = (start: number) => {
      // Mark the insertion point in the unchanged source while assembling backwards.
      if (deferredIndex === undefined && start <= documentEnd && documentEnd <= end) {
        append(page.slice(documentEnd, end));
        deferredIndex = pieces.length;
        append(page.slice(start, documentEnd));
      } else {
        append(page.slice(start, end));
      }
    };
    for (const reference of references) {
      const file = await readLocal(resolve(dirname(pagePath), reference.path));
      if (file === undefined) continue;
      const replacement = await render(reference, file, page);
      if (replacement === undefined) continue;
      appendSource(reference.range.endOffset);
      append(replacement, reference.deferAttribute === undefined ? pieces : deferred);
      end = reference.range.startOffset;
    }
    appendSource(0);
    if (deferred.length) pieces.splice(deferredIndex ?? 0, 0, deferred.reverse().join(""));
    return pieces.reverse().join("");
  }

  async function render(reference: LocalReference, file: LocalFile, page: string): Promise<string | undefined> {
    if (reference.kind === "media") {
      const type = mediaTypes[extname(file.path).toLowerCase()] ?? file.mediaType;
      return `${reference.name}="data:${type};base64,${file.bytes.toString("base64")}"`;
    }
    if (reference.kind === "frame" && (file.mediaType !== "text/html" || stack.has(file.identity))) return;
    const body = decode(file.bytes);
    if (body === undefined) return;
    if (reference.kind === "frame") {
      stack.add(file.identity);
      try {
        return `srcdoc="${escapeAttribute(await embed(body, file.path))}"`;
      } finally {
        stack.delete(file.identity);
      }
    }
    if (reference.kind === "style") {
      return `<style${reference.styleAttributes ?? ""}>${body.replace(/<\/(?=style)/giu, "<\\2f ")}</style>`;
    }
    const { startTag, endTag, attribute, deferAttribute } = reference;
    if (startTag === undefined) return;
    let open = page.slice(startTag.startOffset, startTag.endOffset);
    const removedAttributes = deferAttribute === undefined ? [attribute]
      : [attribute, deferAttribute].sort((a, b) => b.startOffset - a.startOffset);
    for (const removed of removedAttributes) {
      let start = removed.startOffset;
      while (start > startTag.startOffset && "\t\n\f\r ".includes(page[start - 1]!)) start--;
      open = open.slice(0, start - startTag.startOffset) + open.slice(removed.endOffset - startTag.startOffset);
    }
    const close = endTag === undefined ? "</script>" : page.slice(endTag.startOffset, endTag.endOffset);
    // An HTML comment opener combined with a script opener can keep the parser
    // in the double-escaped state, where the real closing tag is only text.
    const script = body.includes("<!--") && /<script/iu.test(body) ? body.replaceAll("<!--", "<\\!--") : body;
    return `${open}${script.replace(/<(?=\/script)/giu, "<\\")}${close}`;
  }
}

function findReferences(page: string) {
  const pending: { node: DefaultTreeAdapterTypes.Node; inTemplate: boolean }[] = [
    { node: parse(page, { sourceCodeLocationInfo: true }), inTemplate: false },
  ];
  const references: LocalReference[] = [];
  let bodyEnd: number | undefined;
  let htmlEnd: number | undefined;
  while (pending.length) {
    const { node, inTemplate } = pending.pop()!;
    if ("childNodes" in node) for (const child of node.childNodes) pending.push({ node: child, inTemplate });
    if (!("tagName" in node) || node.namespaceURI !== html.NS.HTML) continue;
    if (node.tagName === "template") pending.push({ node: (node as DefaultTreeAdapterTypes.Template).content, inTemplate: true });
    const location = node.sourceCodeLocation;
    if (node.tagName === "body") bodyEnd = location?.endTag?.startOffset;
    if (node.tagName === "html") htmlEnd = location?.endTag?.startOffset;
    if (!location?.attrs) continue;
    const value = (name: string) => node.attrs.find((attribute) => attribute.name === name)?.value;
    function add(kind: LocalReference["kind"], name: string, range?: Token.Location, extra?: Partial<LocalReference>) {
      // A suffix belongs to the URL, not to the filename. Percent-encoded
      // delimiters still go through the ordinary authorized filename lookup.
      const path = value(name)?.trim().split(/[?#]/u, 1)[0];
      const attribute = location?.attrs?.[name];
      if (!path || !attribute || /^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(path)) return;
      references.push({ kind, path, attribute, range: range ?? attribute, name, ...extra });
    }
    switch (node.tagName) {
      case "script":
        if (location.startTag) {
          // Inline classic scripts ignore defer, so run those after the body.
          // Module scripts defer by default, and template content stays inert.
          const language = value("language");
          const type = (value("type") ?? (language ? `text/${language}` : "")).trim().toLowerCase();
          const classic = type === "" || /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/u.test(type);
          const deferAttribute = classic && !inTemplate && value("async") === undefined ? location.attrs.defer : undefined;
          // An unclosed raw-text script consumes the rest of the source.
          add("script", "src", { ...location, endOffset: location.endTag?.endOffset ?? page.length }, {
            startTag: location.startTag,
            ...(location.endTag === undefined ? {} : { endTag: location.endTag }),
            ...(deferAttribute === undefined ? {} : { deferAttribute }),
          });
        }
        break;
      case "link":
        if (value("rel")?.toLowerCase().split(/[\t\n\f\r ]+/u).includes("stylesheet")) {
          const styleAttributes = ["media", "title"].map((name) => {
            const attr = value(name);
            return attr === undefined ? "" : ` ${name}="${escapeAttribute(attr)}"`;
          }).join("");
          add("style", "href", location, { styleAttributes });
        }
        break;
      case "iframe":
        if (value("srcdoc") === undefined) add("frame", "src");
        break;
      case "video":
        add("media", "poster");
        // falls through
      case "img":
      case "source":
      case "audio":
        add("media", "src");
        break;
    }
  }
  // The parsed tree can reorder elements (e.g. tables); edits use source order.
  references.sort((left, right) => right.range.startOffset - left.range.startOffset);
  return { references, documentEnd: bodyEnd ?? htmlEnd ?? page.length };
}

function decode(bytes: Buffer): string | undefined {
  try { return utf8.decode(bytes); } catch { return undefined; }
}

function escapeAttribute(value: string): string {
  return value.replace(/[&"<>]/gu, (character) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[character]!);
}

// Common browser image and media formats not already known by the publisher.
const mediaTypes: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
  ".ogv": "video/ogg",
  ".webm": "video/webm",
};
