/**
 * mercury-xml.js — Deterministic Mercury Project (.xml / ZIP-wrapped .xml) Importer
 *
 * Supports:
 *   - Plain XML (<com.local.entities.ProjectDesdac>) from Mercury 4.4 / 6.0 / 6.2
 *   - ZIP-compressed .xml (PK\x03\x04, including Java ZipOutputStream data descriptors) from Mercury 6.x / 7.0
 *   - Full XStream relative & absolute XPath reference resolution (reference="../../...")
 *   - Tier 1: Bytecode-verified Mercury 6.0 / 6.2 / 7.0 schema (SPN & RBD)
 *   - Tier 2: Structural signature auto-discovery fallback for re-obfuscated builds
 *   - Preserves Mercury (x, y) node positions in @mry-layout
 *   - Zero external dependencies (Web DecompressionStream in browser, zlib in Node.js)
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.MercuryXml = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function (globalObj) {
  "use strict";

  const MERCURY_DPI_SCALE = 150; // Mercury stores Point2D$Double in inches at 150px/in

  // =========================================================================
  // 1. ZERO-DEPENDENCY ZIP READER (CENTRAL DIRECTORY + DEFLATE-RAW)
  // =========================================================================

  function toUint8Array(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (typeof input === "string") {
      if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(input);
      const arr = new Uint8Array(input.length);
      for (let i = 0; i < input.length; i++) arr[i] = input.charCodeAt(i) & 0xff;
      return arr;
    }
    throw new Error("Formato de entrada não suportado para importação Mercury XML.");
  }

  function isZipBytes(bytes) {
    return bytes && bytes.length >= 4 &&
      bytes[0] === 0x50 && bytes[1] === 0x4b &&
      (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
      (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08);
  }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder !== "undefined") {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
    if (typeof Buffer !== "undefined") {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    }
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  async function inflateRaw(compressedBytes) {
    // Node.js path
    if (typeof process !== "undefined" && process.versions && process.versions.node && typeof require === "function") {
      const zlib = require("zlib");
      const out = zlib.inflateRawSync(Buffer.from(compressedBytes.buffer, compressedBytes.byteOffset, compressedBytes.byteLength));
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    }
    // Modern Browser path (Chrome 80+, Edge 80+, Firefox 113+, Safari 16.4+)
    if (typeof DecompressionStream !== "undefined") {
      const ds = new DecompressionStream("deflate-raw");
      const writer = ds.writable.getWriter();
      writer.write(compressedBytes);
      writer.close();
      const reader = ds.readable.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return merged;
    }
    throw new Error("Este navegador não suporta DecompressionStream('deflate-raw') para descompactar arquivos .xml ZIP do Mercury.");
  }

  function readUint16LE(bytes, off) {
    return bytes[off] | (bytes[off + 1] << 8);
  }

  function readUint32LE(bytes, off) {
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
  }

  async function unzipMercuryXml(bytes) {
    // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards
    const minEocd = Math.max(0, bytes.length - 65557);
    let eocdOff = -1;
    for (let i = bytes.length - 22; i >= minEocd; i--) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
        eocdOff = i;
        break;
      }
    }
    if (eocdOff < 0) {
      throw new Error("Arquivo ZIP do Mercury inválido ou truncado (EOCD não encontrado).");
    }

    const totalEntries = readUint16LE(bytes, eocdOff + 10);
    const cdOffset = readUint32LE(bytes, eocdOff + 16);

    const entries = [];
    let pos = cdOffset;
    for (let idx = 0; idx < totalEntries && pos + 46 <= bytes.length; idx++) {
      if (readUint32LE(bytes, pos) !== 0x02014b50) break;
      const method = readUint16LE(bytes, pos + 10);
      const compSize = readUint32LE(bytes, pos + 20);
      const uncompSize = readUint32LE(bytes, pos + 24);
      const nameLen = readUint16LE(bytes, pos + 28);
      const extraLen = readUint16LE(bytes, pos + 30);
      const commentLen = readUint16LE(bytes, pos + 32);
      const localHeaderOff = readUint32LE(bytes, pos + 42);
      const name = decodeUtf8(bytes.subarray(pos + 46, pos + 46 + nameLen));
      entries.push({ name, method, compSize, uncompSize, localHeaderOff });
      pos += 46 + nameLen + extraLen + commentLen;
    }

    if (entries.length === 0) {
      throw new Error("Arquivo ZIP do Mercury não contém entradas.");
    }

    // Prefer .xml entry; fallback to first non-directory entry
    const target = entries.find((e) => /\.xml$/i.test(e.name) && !e.name.endsWith("/")) ||
      entries.find((e) => !e.name.endsWith("/")) ||
      entries[0];

    const lh = target.localHeaderOff;
    if (lh + 30 > bytes.length || readUint32LE(bytes, lh) !== 0x04034b50) {
      throw new Error("Cabeçalho local ZIP corrompido no arquivo Mercury.");
    }
    const lhNameLen = readUint16LE(bytes, lh + 26);
    const lhExtraLen = readUint16LE(bytes, lh + 28);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const compData = bytes.subarray(dataStart, dataStart + target.compSize);

    let xmlBytes;
    if (target.method === 0) {
      xmlBytes = compData;
    } else if (target.method === 8) {
      xmlBytes = await inflateRaw(compData);
    } else {
      throw new Error(`Método de compressão ZIP não suportado (${target.method}).`);
    }

    return {
      xmlText: decodeUtf8(xmlBytes),
      entryName: target.name,
      wasCompressed: true
    };
  }

  async function extractMercuryXmlText(input) {
    if (typeof input === "string") {
      const trimmed = input.trimStart();
      if (trimmed.startsWith("<")) {
        return { xmlText: input, entryName: null, wasCompressed: false };
      }
      if (trimmed.startsWith("PK")) {
        throw new Error("Este arquivo .xml do Mercury está compactado em formato binário ZIP. Abra-o pelo seletor de arquivos ou arraste o arquivo diretamente para o MRY Studio.");
      }
      return { xmlText: input, entryName: null, wasCompressed: false };
    }
    const bytes = toUint8Array(input);
    if (isZipBytes(bytes)) {
      return await unzipMercuryXml(bytes);
    }
    return { xmlText: decodeUtf8(bytes), entryName: null, wasCompressed: false };
  }

  // =========================================================================
  // 2. UNIVERSAL XML TREE PARSER (NATIVE DOMParser IN BROWSER, PURE JS IN NODE)
  // =========================================================================

  function decodeXmlEntities(str) {
    if (!str || str.indexOf("&") === -1) return str;
    return str
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
      .replace(/&amp;/g, "&");
  }

  function parseXmlPureJs(xmlText) {
    // Fast zero-dependency XML tree builder for Node.js tests (handles comments, CDATA, PI, self-closing tags, attributes)
    const len = xmlText.length;
    let i = 0;
    const rootHolder = { tag: "#document", attrs: {}, children: [], text: "", parent: null };
    const stack = [rootHolder];

    while (i < len) {
      const lt = xmlText.indexOf("<", i);
      if (lt === -1) {
        if (stack.length > 1) stack[stack.length - 1].text += decodeXmlEntities(xmlText.slice(i));
        break;
      }
      if (lt > i && stack.length > 1) {
        const cur = stack[stack.length - 1];
        if (cur.children.length === 0) {
          cur.text += decodeXmlEntities(xmlText.slice(i, lt));
        }
      }
      i = lt;

      // Comment <!-- ... -->
      if (xmlText.startsWith("<!--", i)) {
        const end = xmlText.indexOf("-->", i + 4);
        i = end === -1 ? len : end + 3;
        continue;
      }
      // CDATA <![CDATA[ ... ]]>
      if (xmlText.startsWith("<![CDATA[", i)) {
        const end = xmlText.indexOf("]]>", i + 9);
        const content = end === -1 ? xmlText.slice(i + 9) : xmlText.slice(i + 9, end);
        if (stack.length > 1) stack[stack.length - 1].text += content;
        i = end === -1 ? len : end + 3;
        continue;
      }
      // PI <? ... ?> or DOCTYPE <! ... >
      if (xmlText[i + 1] === "?" || xmlText[i + 1] === "!") {
        const end = xmlText.indexOf(">", i + 2);
        i = end === -1 ? len : end + 1;
        continue;
      }
      // Closing tag </tag>
      if (xmlText[i + 1] === "/") {
        const end = xmlText.indexOf(">", i + 2);
        if (stack.length > 1) stack.pop();
        i = end === -1 ? len : end + 1;
        continue;
      }
      // Opening tag <tag attr="val" ...> or <tag .../>
      // Find matching '>' outside quotes
      let gt = i + 1;
      let inQ = null;
      while (gt < len) {
        const ch = xmlText[gt];
        if (inQ) {
          if (ch === inQ) inQ = null;
        } else if (ch === '"' || ch === "'") {
          inQ = ch;
        } else if (ch === ">") {
          break;
        }
        gt++;
      }
      if (gt >= len) break;

      let inner = xmlText.slice(i + 1, gt).trim();
      let selfClose = false;
      if (inner.endsWith("/")) {
        selfClose = true;
        inner = inner.slice(0, -1).trim();
      }
      const sp = inner.search(/[\s]/);
      const tag = sp === -1 ? inner : inner.slice(0, sp);
      const attrs = {};
      if (sp !== -1) {
        const attrStr = inner.slice(sp + 1);
        const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let m;
        while ((m = attrRe.exec(attrStr)) !== null) {
          attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
        }
      }
      const parent = stack[stack.length - 1];
      const node = { tag, attrs, children: [], text: "", parent };
      parent.children.push(node);
      if (!selfClose) stack.push(node);
      i = gt + 1;
    }

    if (rootHolder.children.length === 0) {
      throw new Error("XML inválido: nenhum elemento raiz encontrado.");
    }
    return rootHolder.children[0];
  }

  function wrapDomElement(el, parent) {
    const attrs = {};
    if (el.attributes) {
      for (let i = 0; i < el.attributes.length; i++) {
        const a = el.attributes[i];
        attrs[a.name] = a.value;
      }
    }
    const children = [];
    let text = "";
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1) {
        children.push(wrapDomElement(c, null));
      } else if ((c.nodeType === 3 || c.nodeType === 4) && children.length === 0) {
        text += c.nodeValue || "";
      }
    }
    const node = { tag: el.tagName, attrs, children, text, parent };
    for (let i = 0; i < children.length; i++) children[i].parent = node;
    return node;
  }

  function parseXmlTree(xmlText) {
    // Strip BOM if present
    const clean = xmlText.charCodeAt(0) === 0xfeff ? xmlText.slice(1) : xmlText;
    if (typeof DOMParser !== "undefined") {
      const doc = new DOMParser().parseFromString(clean, "application/xml");
      const err = doc.getElementsByTagName("parsererror");
      if (err && err.length > 0) {
        throw new Error("Erro ao analisar XML do Mercury: " + (err[0].textContent || "XML malformado").slice(0, 180));
      }
      return wrapDomElement(doc.documentElement, null);
    }
    return parseXmlPureJs(clean);
  }

  // =========================================================================
  // 3. XSTREAM RELATIVE & ABSOLUTE XPATH REFERENCE RESOLVER
  // =========================================================================

  function createResolver(xmlRoot) {
    const cache = new WeakMap();

    function resolve(node, depth = 0) {
      if (!node || depth > 25) return node;
      const ref = node.attrs && node.attrs.reference;
      if (!ref) return node;
      if (cache.has(node)) return cache.get(node);

      let cur = ref.startsWith("/") ? xmlRoot : node;
      const parts = ref.split("/").filter(Boolean);
      let startIdx = 0;
      if (ref.startsWith("/") && parts[0] === xmlRoot.tag) {
        startIdx = 1;
      }

      for (let p = startIdx; p < parts.length; p++) {
        const part = parts[p];
        if (part === "..") {
          if (!cur.parent) return node;
          cur = cur.parent;
        } else if (part === ".") {
          continue;
        } else {
          const m = part.match(/^(.+?)(?:\[(\d+)\])?$/);
          if (!m) return node;
          const tag = m[1];
          const idx = m[2] ? parseInt(m[2], 10) - 1 : 0;
          let seen = 0;
          let found = null;
          for (let ci = 0; ci < cur.children.length; ci++) {
            if (cur.children[ci].tag === tag) {
              if (seen === idx) {
                found = cur.children[ci];
                break;
              }
              seen++;
            }
          }
          if (!found) return node;
          cur = found;
        }
      }

      const finalNode = cur && cur.attrs && cur.attrs.reference ? resolve(cur, depth + 1) : cur;
      cache.set(node, finalNode);
      return finalNode;
    }

    return resolve;
  }

  // Helper queries on normalized tree nodes
  function childByTag(node, tag, opts) {
    if (!node) return null;
    const requireDefinedIn = opts && opts.definedIn;
    const forbidDefinedIn = opts && opts.noDefinedIn;
    for (let i = 0; i < node.children.length; i++) {
      const c = node.children[i];
      if (c.tag !== tag) continue;
      if (requireDefinedIn && c.attrs["defined-in"] !== requireDefinedIn) continue;
      if (forbidDefinedIn && c.attrs["defined-in"]) continue;
      return c;
    }
    return null;
  }

  function childrenByTag(node, tag) {
    if (!node) return [];
    const out = [];
    for (let i = 0; i < node.children.length; i++) {
      if (node.children[i].tag === tag) out.push(node.children[i]);
    }
    return out;
  }

  function textOf(node, resolve) {
    if (!node) return "";
    const r = resolve ? resolve(node) : node;
    return (r && r.text ? r.text : "").trim();
  }

  function sanitizeIdent(raw, fallback) {
    const cleaned = String(raw || "")
      .trim()
      .replace(/[^A-Za-z0-9_]/g, "_")
      .replace(/^([0-9])/, "_$1");
    return cleaned || fallback || "Model";
  }

  // =========================================================================
  // 4. SPN EXTRACTION (TIER 1 BYTECODE SCHEMA + TIER 2 STRUCTURAL FALLBACK)
  // =========================================================================

  function extractPoint2D(node, resolve) {
    if (!node) return null;
    const r = resolve(node);
    const xEl = childByTag(r, "x");
    const yEl = childByTag(r, "y");
    if (!xEl || !yEl) return null;
    const x = parseFloat(textOf(xEl));
    const y = parseFloat(textOf(yEl));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  }

  function extractIfElseString(ieNode, resolve) {
    if (!ieNode) return "";
    const r = resolve(ieNode);
    // Tier 1: IfElseExpression.YYqi7YMkywwjRFe5Kim stores exact raw string
    const raw = childByTag(r, "YYqi7YMkywwjRFe5Kim");
    if (raw) {
      const t = textOf(raw, resolve);
      if (t) return t;
    }
    // Tier 2 fallback: find direct leaf string child containing IF( or # or identifier/number
    for (const c of r.children) {
      const rc = resolve(c);
      if (rc.children.length === 0) {
        const t = textOf(rc);
        if (t) return t;
      }
    }
    return "";
  }

  function extractRandomParamProvider(providerNode, resolve) {
    const r = resolve(providerNode);
    if (!r) return "1.0";
    // DefaulRandomParameterProvider -> <Szzuzda1Wy8znaA6m5P>1.0</Szzuzda1Wy8znaA6m5P>
    // ExpressionRandomParameterProvider / org.modcs.tools.spn.gui.YYqi7YMkywwjRFe5Kim -> <Szzuzda1Wy8znaA6m5P><YYqi7YMkywwjRFe5Kim>expr</YYqi7YMkywwjRFe5Kim>...
    const first = childByTag(r, "Szzuzda1Wy8znaA6m5P") || r.children[0];
    if (!first) return textOf(r) || "1.0";
    const rf = resolve(first);
    if (rf.children.length === 0) {
      return textOf(rf) || "1.0";
    }
    const expr = extractIfElseString(rf, resolve);
    return expr || "1.0";
  }

  function extractRandomVariate(rvgNode, resolve) {
    const r = resolve(rvgNode);
    if (!r) return { isExponential: true, delayExpr: "1.0", distName: "Exponential", params: [] };
    const cls = r.attrs.class || r.tag || "";
    const simpleCls = cls.split(".").pop() || "ExponentialRandomVariateGenerator";
    const distName = simpleCls
      .replace(/RandomVariateGenerator$/, "")
      .replace(/VariateGenerator$/, "") || "Exponential";

    // Find parameter map (<YYqi7YMkywwjRFe5Kim> or any child containing <entry>)
    let mapNode = childByTag(r, "YYqi7YMkywwjRFe5Kim");
    if (!mapNode || !mapNode.children.some((c) => c.tag === "entry")) {
      mapNode = r.children.find((c) => resolve(c).children.some((sc) => sc.tag === "entry")) || null;
    }

    const params = [];
    if (mapNode) {
      const rm = resolve(mapNode);
      for (const entry of rm.children) {
        if (entry.tag !== "entry") continue;
        const re = resolve(entry);
        const keyNode = childByTag(re, "string") || re.children[0];
        const valNode = re.children.find((c) => c !== keyNode);
        if (!keyNode || !valNode) continue;
        const rawKey = textOf(keyNode, resolve);
        const val = extractRandomParamProvider(valNode, resolve);
        params.push({ rawKey, key: rawKey.replace(/\s+/g, "_"), value: val });
      }
    }

    if (/^Exponential$/i.test(distName)) {
      const meanParam = params.find((p) => /mean/i.test(p.rawKey)) || params[0];
      return {
        isExponential: true,
        distName: "Exponential",
        delayExpr: meanParam ? meanParam.value : "1.0",
        params
      };
    }

    return {
      isExponential: false,
      distName,
      delayExpr: params.length > 0 ? params[0].value : "1.0",
      params
    };
  }

  function extractArc(arcNode, resolve, placeTagHint) {
    const r = resolve(arcNode);
    if (!r) return null;

    // Place node: Tier 1 = YYqi7YMkywwjRFe5Kim; Tier 2 = child resolving to a Place object
    let placeNode = childByTag(r, "YYqi7YMkywwjRFe5Kim");
    if (placeNode) placeNode = resolve(placeNode);
    if (!placeNode || placeNode.children.length === 0) {
      placeNode = r.children.map((c) => resolve(c)).find((rc) =>
        (placeTagHint && rc.tag === placeTagHint) ||
        rc.children.some((sc) => sc.attrs && sc.attrs.class === "java.awt.geom.Point2D$Double")
      );
    }
    if (!placeNode) return null;
    const placeName = extractPlaceName(placeNode, resolve);
    if (!placeName) return null;

    // Multiplicity: check IfElseExpression (second Szzuzda1Wy8znaA6m5P without defined-in, or any complex child with IfElseExpression string)
    let mult = "";
    const ieNode = childByTag(r, "Szzuzda1Wy8znaA6m5P", { noDefinedIn: true });
    if (ieNode) {
      const rie = resolve(ieNode);
      if (rie.children.length > 0) {
        mult = extractIfElseString(rie, resolve);
      }
    }
    if (!mult) {
      // Tier 2 fallback: check if any child has an IfElse string child
      for (const c of r.children) {
        if (c.attrs["defined-in"] || c.attrs.class === "java.awt.geom.Point2D$Double") continue;
        const rc = resolve(c);
        if (rc === placeNode) continue;
        if (rc.children.length > 0 && rc.children.some((sc) => textOf(sc, resolve).toUpperCase().startsWith("IF("))) {
          mult = extractIfElseString(rc, resolve);
          break;
        }
      }
    }
    if (!mult) {
      // Static integer weight: Tier 1 = mO9gdYnZSuJR1LmL3vFI
      const wNode = childByTag(r, "mO9gdYnZSuJR1LmL3vFI");
      const wTxt = wNode ? textOf(wNode, resolve) : "";
      if (wTxt && /^\d+$/.test(wTxt) && parseInt(wTxt, 10) > 1) {
        mult = wTxt;
      } else {
        mult = "1";
      }
    }

    return { place: placeName, mult: mult.trim() || "1" };
  }

  function extractPlaceName(placeNode, resolve) {
    const r = resolve(placeNode);
    const n1 = childByTag(r, "Szzuzda1Wy8znaA6m5P");
    if (n1) {
      const t = textOf(n1, resolve);
      if (t) return t;
    }
    for (const c of r.children) {
      const rc = resolve(c);
      if (rc.children.length === 0) {
        const t = textOf(rc);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return t;
      }
    }
    return "";
  }

  function extractPlace(placeNode, resolve) {
    const r = resolve(placeNode);
    const name = extractPlaceName(r, resolve);
    if (!name) return null;

    // Prefer symbolic marking (jbFGuZwO3YVVN4TUFxMv or mO9gdYnZSuJR1LmL3vFI) over mutated runtime token-game count (YYqi7YMkywwjRFe5Kim)
    const sym1 = textOf(childByTag(r, "jbFGuZwO3YVVN4TUFxMv"), resolve);
    const sym2 = textOf(childByTag(r, "mO9gdYnZSuJR1LmL3vFI"), resolve);
    const numMark = textOf(childByTag(r, "YYqi7YMkywwjRFe5Kim"), resolve);

    let tokens = "0";
    if (sym1 && sym1 !== "0") tokens = sym1;
    else if (sym2 && sym2 !== "0") tokens = sym2;
    else if (numMark && numMark !== "0") tokens = numMark;
    else if (sym1) tokens = sym1;
    else if (sym2) tokens = sym2;
    else if (numMark) tokens = numMark;

    // Position: prefer java.awt.geom.Point2D$Double * 150 (consistent with transitions which only have Point2D$Double!), fallback to java.awt.Point
    let pos = null;
    const p2d = childByTag(r, "FDXD43pkpmKenzTqtw4q") ||
      r.children.find((c) => c.attrs && c.attrs.class === "java.awt.geom.Point2D$Double");
    if (p2d) {
      const pt = extractPoint2D(p2d, resolve);
      if (pt) pos = { x: pt.x * MERCURY_DPI_SCALE, y: pt.y * MERCURY_DPI_SCALE };
    }
    if (!pos) {
      const pInt = childByTag(r, "ZhtdCmZro6yfqW1YjvaY") ||
        r.children.find((c) => c.attrs && c.attrs.class === "java.awt.Point");
      if (pInt) pos = extractPoint2D(pInt, resolve);
    }

    return { name, tokens, pos };
  }

  function extractTransition(transNode, resolve, placeTagHint) {
    const r = resolve(transNode);
    if (!r) return null;

    // Transition base fields (defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ" or first occurrence)
    const BASE_CLS = "abcde.HsEpPsQMaYq5MsDD3JIJ";
    const nameEl = childByTag(r, "Szzuzda1Wy8znaA6m5P", { definedIn: BASE_CLS }) ||
      r.children.find((c) => c.tag === "Szzuzda1Wy8znaA6m5P" && resolve(c).children.length === 0 && !/^\d+(\.\d+)?$/.test(textOf(c, resolve)));
    const name = textOf(nameEl, resolve);
    if (!name) return null;

    // Detect Immediate vs Timed:
    //   Tier 1: tag === "abcde.s8jXmKxOtmi7wz3cqMfS" (TransitionImmediate) vs "abcde.D0ykUwKwqzv341NC8ghj" (TransitionExponential)
    //   Tier 2: Timed transitions have a RandomVariateGenerator child (class containing "randomvariates")
    const rvgNode = r.children.find((c) => c.attrs && /randomvariates/i.test(c.attrs.class || ""));
    const isImmediate = r.tag === "abcde.s8jXmKxOtmi7wz3cqMfS" ||
      (!rvgNode && r.tag !== "abcde.D0ykUwKwqzv341NC8ghj");

    // Firing / Server policy (base field YYqi7YMkywwjRFe5Kim)
    const serverEl = childByTag(r, "YYqi7YMkywwjRFe5Kim", { definedIn: BASE_CLS }) ||
      r.children.find((c) => /^(SINGLE_SERVER|INFINITY_SERVER|K_SERVER)$/i.test(textOf(c, resolve)));
    const serverRaw = textOf(serverEl, resolve);
    let serverType = "";
    if (/INFINITY/i.test(serverRaw)) serverType = "InfiniteServer";
    else if (/SINGLE/i.test(serverRaw)) serverType = "ExclusiveServer";

    // Arcs: Tier 1 = yWmtn6d2doiKX4QxaSdU (inputs), jbFGuZwO3YVVN4TUFxMv (outputs), EK59Mhbt1hylyRwuMSBD (inhibitors)
    let inList = childByTag(r, "yWmtn6d2doiKX4QxaSdU");
    let outList = childByTag(r, "jbFGuZwO3YVVN4TUFxMv");
    let inhList = childByTag(r, "EK59Mhbt1hylyRwuMSBD");

    // Tier 2 structural fallback for re-obfuscated Mercury builds:
    // In Transition.java, the 3 arc ArrayLists always appear in order: [inputs, outputs, inhibitors],
    // and each arc item has a child resolving to a Place (contains Point2D$Double).
    if (!inList && !outList && !inhList) {
      const arcLists = [];
      for (const c of r.children) {
        const rc = resolve(c);
        if (rc.children.length === 0) continue;
        const firstArc = resolve(rc.children[0]);
        const refsPlace = firstArc.children.some((ac) => {
          const rac = resolve(ac);
          return (placeTagHint && rac.tag === placeTagHint) ||
            rac.children.some((sc) => sc.attrs && sc.attrs.class === "java.awt.geom.Point2D$Double");
        });
        if (refsPlace) arcLists.push(rc);
      }
      if (arcLists.length >= 1) inList = arcLists[0];
      if (arcLists.length >= 2) outList = arcLists[1];
      if (arcLists.length >= 3) inhList = arcLists[2];
    }

    const inputs = inList ? resolve(inList).children.map((a) => extractArc(a, resolve, placeTagHint)).filter(Boolean) : [];
    const outputs = outList ? resolve(outList).children.map((a) => extractArc(a, resolve, placeTagHint)).filter(Boolean) : [];
    const inhibitors = inhList ? resolve(inhList).children.map((a) => extractArc(a, resolve, placeTagHint)).filter(Boolean) : [];

    // Position: LCIws3JWF5lWCjhafOk (Point2D$Double in inches)
    let pos = null;
    const posNode = childByTag(r, "LCIws3JWF5lWCjhafOk") ||
      r.children.find((c) => c.attrs && c.attrs.class === "java.awt.geom.Point2D$Double");
    if (posNode) {
      const pt = extractPoint2D(posNode, resolve);
      if (pt) pos = { x: pt.x * MERCURY_DPI_SCALE, y: pt.y * MERCURY_DPI_SCALE };
    }

    if (isImmediate) {
      // TransitionImmediate fields (no defined-in):
      //   Szzuzda1Wy8znaA6m5P (int) = priority
      //   YYqi7YMkywwjRFe5Kim (String) = weight expression (optional)
      //   mO9gdYnZSuJR1LmL3vFI (double) = weight numeric
      //   ZhtdCmZro6yfqW1YjvaY (IfElseExpression) = weight IF expression (optional)
      //   yWmtn6d2doiKX4QxaSdU (String, no children) = enablingFunction guard! (Careful: base class also has yWmtn6d2doiKX4QxaSdU = ArrayList<ArcInput>)
      const prioEl = childByTag(r, "Szzuzda1Wy8znaA6m5P", { noDefinedIn: true });
      const priority = textOf(prioEl, resolve) || "1";

      const weightExprEl = childByTag(r, "YYqi7YMkywwjRFe5Kim", { noDefinedIn: true });
      const weightNumEl = childByTag(r, "mO9gdYnZSuJR1LmL3vFI", { noDefinedIn: true });
      const weightIfEl = childByTag(r, "ZhtdCmZro6yfqW1YjvaY", { noDefinedIn: true });
      let weight = "";
      if (weightIfEl && resolve(weightIfEl).children.length > 0) {
        weight = extractIfElseString(weightIfEl, resolve);
      }
      if (!weight) weight = textOf(weightExprEl, resolve);
      if (!weight) weight = textOf(weightNumEl, resolve) || "1.0";

      // Immediate guard string: second yWmtn6d2doiKX4QxaSdU (leaf string, not the ArrayList of input arcs) or base ZhtdCmZro6yfqW1YjvaY
      const yWmAll = childrenByTag(r, "yWmtn6d2doiKX4QxaSdU");
      let guard = "";
      for (const el of yWmAll) {
        const re = resolve(el);
        if (re.children.length === 0 && textOf(re)) {
          guard = textOf(re);
          break;
        }
      }
      if (!guard) {
        const baseGuard = childByTag(r, "ZhtdCmZro6yfqW1YjvaY", { definedIn: BASE_CLS });
        guard = textOf(baseGuard, resolve);
      }

      return {
        kind: "immediate",
        name,
        inputs,
        outputs,
        inhibitors,
        priority,
        weight,
        guard,
        pos
      };
    }

    // TransitionExponential (timedTransition):
    //   Szzuzda1Wy8znaA6m5P (no defined-in) = RandomVariateGenerator
    //   FDXD43pkpmKenzTqtw4q (no defined-in) = guard expression string
    //   ZhtdCmZro6yfqW1YjvaY (no defined-in, int) = priority / server count
    const rvg = extractRandomVariate(rvgNode || childByTag(r, "Szzuzda1Wy8znaA6m5P", { noDefinedIn: true }), resolve);
    const guardEl = childByTag(r, "FDXD43pkpmKenzTqtw4q", { noDefinedIn: true });
    let guard = textOf(guardEl, resolve);
    if (!guard) {
      const baseGuard = childByTag(r, "ZhtdCmZro6yfqW1YjvaY", { definedIn: BASE_CLS });
      guard = textOf(baseGuard, resolve);
    }
    const prioEl = childByTag(r, "ZhtdCmZro6yfqW1YjvaY", { noDefinedIn: true });
    const priority = textOf(prioEl, resolve) || "1";

    return {
      kind: "timed",
      name,
      inputs,
      outputs,
      inhibitors,
      rvg,
      serverType,
      priority,
      guard,
      pos
    };
  }

  function extractSpnFromModelNode(spnNode, resolve, tabName, projectName) {
    const m = resolve(spnNode);
    if (!m) return null;

    // Tier 1 field names on EDSPN (abcde.bBeE6WXUasxiNAHqYic):
    //   jbFGuZwO3YVVN4TUFxMv = ArrayList<Place>
    //   LCIws3JWF5lWCjhafOk = ArrayList<Transition>
    //   KuQjagj4MdTpQIi0Ohsd = ArrayList<RewardMeasure>
    //   Z0WbnSGepwFh9BHWDA0g = ArrayList<Definition>
    let placesContainer = childByTag(m, "jbFGuZwO3YVVN4TUFxMv");
    let transContainer = childByTag(m, "LCIws3JWF5lWCjhafOk");
    let metricsContainer = childByTag(m, "KuQjagj4MdTpQIi0Ohsd");
    let paramsContainer = childByTag(m, "Z0WbnSGepwFh9BHWDA0g");

    // Tier 2 structural discovery fallback if obfuscated tags differ in another Mercury build
    if (!placesContainer || !transContainer) {
      for (const c of m.children) {
        const rc = resolve(c);
        if (rc.children.length === 0) continue;
        const first = resolve(rc.children[0]);
        const childTexts = first.children.map((sc) => textOf(sc, resolve));
        const childClasses = first.children.map((sc) => (sc.attrs && sc.attrs.class) || "");
        if (!placesContainer && childClasses.includes("java.awt.Point") && childClasses.includes("java.awt.geom.Point2D$Double")) {
          placesContainer = rc;
        } else if (!transContainer && childTexts.some((t) => /^(SINGLE_SERVER|INFINITY_SERVER|RACE_WITH_ENABLING_MEMORY)$/.test(t))) {
          transContainer = rc;
        } else if (!paramsContainer && childTexts.some((t) => /^(INTEGER|DOUBLE)$/.test(t))) {
          paramsContainer = rc;
        } else if (!metricsContainer && childTexts.some((t) => /^[PE]\{/.test(t))) {
          metricsContainer = rc;
        }
      }
    }

    const rawPlaces = placesContainer ? resolve(placesContainer).children : [];
    const rawTrans = transContainer ? resolve(transContainer).children : [];
    const rawMetrics = metricsContainer ? resolve(metricsContainer).children : [];
    const rawParams = paramsContainer ? resolve(paramsContainer).children : [];

    if (rawPlaces.length === 0 && rawTrans.length === 0) return null;

    const placeTagHint = rawPlaces.length > 0 ? resolve(rawPlaces[0]).tag : "abcde.A2MdclfIIoMRhyjDBH22";
    const places = rawPlaces.map((p) => extractPlace(p, resolve)).filter(Boolean);
    const transitions = rawTrans.map((t) => extractTransition(t, resolve, placeTagHint)).filter(Boolean);

    const params = [];
    const integerParamNames = [];
    for (const p of rawParams) {
      const rp = resolve(p);
      const pName = textOf(childByTag(rp, "Szzuzda1Wy8znaA6m5P") || rp.children[0], resolve);
      const pType = textOf(childByTag(rp, "YYqi7YMkywwjRFe5Kim") || rp.children[1], resolve);
      const pVal = textOf(childByTag(rp, "mO9gdYnZSuJR1LmL3vFI") || rp.children[2], resolve);
      if (pName && pVal !== "") {
        params.push({ name: pName, type: pType || "DOUBLE", value: pVal });
        if (/^INTEGER$/i.test(pType)) integerParamNames.push(pName);
      }
    }

    const metrics = [];
    for (const me of rawMetrics) {
      const rm = resolve(me);
      const mName = textOf(childByTag(rm, "Szzuzda1Wy8znaA6m5P") || rm.children[0], resolve);
      const mExpr = textOf(childByTag(rm, "mO9gdYnZSuJR1LmL3vFI"), resolve) ||
        rm.children.map((c) => textOf(c, resolve)).find((t) => /^[PE]\{/.test(t)) || "";
      const mLastVal = textOf(childByTag(rm, "FDXD43pkpmKenzTqtw4q"), resolve);
      if (mName && mExpr) {
        metrics.push({ name: mName, expr: mExpr, lastSavedValue: mLastVal });
      }
    }

    return {
      modelType: "SPN",
      tabName: tabName || "SPN 1",
      modelName: sanitizeIdent(projectName || tabName || "Model", "Model"),
      params,
      integerParamNames,
      places,
      transitions,
      metrics
    };
  }

  function formatSpnArc(arc) {
    if (!arc.mult || arc.mult === "1") return arc.place;
    if (/^\d+$/.test(arc.mult) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(arc.mult)) {
      return `${arc.place}(${arc.mult})`;
    }
    // Conditional IF(...) expression — prefix leading space inside quotes so Mercury 6.2 CLI bypasses OPN sub-parser bug
    const clean = arc.mult.trim();
    const exprStr = /^IF\b/i.test(clean) ? ` ${clean}` : clean;
    return `${arc.place}("${exprStr}")`;
  }

  function normalizeTimedGuardForMry(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    // Convert Mercury GUI single '=' to '==' and '/=' to '!='
    let out = s
      .replace(/\/=/g, "!=")
      .replace(/([^<>!=])=([^=])/g, "$1==$2");
    if (!out.startsWith("(") || !out.endsWith(")")) out = `(${out})`;
    return out;
  }

  function buildSpnMryCode(spn) {
    const lines = [];
    const hasNonExp = spn.transitions.some((t) => t.kind === "timed" && t.rvg && !t.rvg.isExponential);

    // Parameters
    if (spn.params.length > 0) {
      for (const p of spn.params) {
        lines.push(`${p.name} = ${p.value};`);
      }
      lines.push("");
    }

    lines.push(`SPN ${spn.modelName}{`);
    lines.push("");

    // Places
    for (const pl of spn.places) {
      if (pl.tokens && pl.tokens !== "0") {
        lines.push(`    place ${pl.name}( tokens = ${pl.tokens} );`);
      } else {
        lines.push(`    place ${pl.name};`);
      }
    }
    lines.push("");

    // Transitions
    for (const tr of spn.transitions) {
      const props = [];
      if (tr.inputs.length > 0) {
        props.push(`inputs = [${tr.inputs.map(formatSpnArc).join(", ")}]`);
      }
      if (tr.inhibitors.length > 0) {
        props.push(`inhibitors = [${tr.inhibitors.map(formatSpnArc).join(", ")}]`);
      }
      if (tr.outputs.length > 0) {
        props.push(`outputs = [${tr.outputs.map(formatSpnArc).join(", ")}]`);
      }

      if (tr.kind === "immediate") {
        if (tr.priority && tr.priority !== "1") props.push(`priority = ${tr.priority}`);
        if (tr.weight) {
          const needsQuote = /[#\s]|^IF\b/i.test(tr.weight);
          props.push(`weight = ${needsQuote ? `"${tr.weight}"` : tr.weight}`);
        }
        if (tr.guard) {
          props.push(`enablingFunction = "${tr.guard.replace(/"/g, '\\"')}"`);
        }
        lines.push(`    immediateTransition ${tr.name}(`);
        for (let i = 0; i < props.length; i++) {
          lines.push(`        ${props[i]}${i < props.length - 1 ? "," : ""}`);
        }
        lines.push("    );");
        lines.push("");
      } else {
        // Timed transition
        if (tr.rvg && !tr.rvg.isExponential) {
          const pStr = tr.rvg.params.map((p) => {
            const needsQuote = /[#\s]|^IF\b/i.test(p.value);
            return `${p.key} = ${needsQuote ? `"${p.value}"` : p.value}`;
          }).join(", ");
          props.push(`delay = ( type = "${tr.rvg.distName}", parameters = ( ${pStr} ) )`);
        } else {
          const dExpr = (tr.rvg && tr.rvg.delayExpr) || "1.0";
          const needsQuote = /[#\s]|^IF\b/i.test(dExpr);
          props.push(`delay = ${needsQuote ? `"${dExpr}"` : dExpr}`);
        }
        if (tr.serverType === "InfiniteServer") {
          props.push(`serverType = "InfiniteServer"`);
        }
        if (tr.priority && tr.priority !== "1") {
          props.push(`priority = ${tr.priority}`);
        }
        if (tr.guard) {
          props.push(`guardExpression = ${normalizeTimedGuardForMry(tr.guard)}`);
        }
        lines.push(`    timedTransition ${tr.name}(`);
        for (let i = 0; i < props.length; i++) {
          lines.push(`        ${props[i]}${i < props.length - 1 ? "," : ""}`);
        }
        lines.push("    );");
        lines.push("");
      }
    }

    // Metrics
    const analysisFn = hasNonExp ? "stationarySimulation" : "stationaryAnalysis";
    for (const m of spn.metrics) {
      lines.push(`    metric ${m.name} = ${analysisFn}( expression = "${m.expr}" );`);
    }

    lines.push("}");
    lines.push("");

    // Main block
    lines.push("main {");
    if (spn.integerParamNames.length > 0) {
      lines.push(`    setIntegerParameters(${spn.integerParamNames.map((n) => `"${n}"`).join(", ")});`);
    }
    for (const m of spn.metrics) {
      lines.push(`    res_${m.name} = solve(${spn.modelName}, ${m.name});`);
      lines.push(`    println("${m.name} = " .. res_${m.name});`);
    }
    lines.push("}");

    // Build @mry-layout from Mercury coordinates (scaled and shifted cleanly to avoid clipping)
    const positioned = [];
    for (const pl of spn.places) {
      if (pl.pos) positioned.push({ name: pl.name, x: pl.pos.x, y: pl.pos.y });
    }
    for (const tr of spn.transitions) {
      if (tr.pos) positioned.push({ name: tr.name, x: tr.pos.x, y: tr.pos.y });
    }
    if (positioned.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      for (const p of positioned) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
      }
      // Slight 1.35x breathing factor so Mercury's compact inch grid reads spaciously in MRY Studio
      const SCALE = 1.35;
      const PAD = 110;
      const nodes = {};
      for (const p of positioned) {
        nodes[p.name] = [
          Math.round((p.x - minX) * SCALE + PAD),
          Math.round((p.y - minY) * SCALE + PAD)
        ];
      }
      lines.push("");
      lines.push(`/* @mry-layout ${JSON.stringify({ nodes })} */`);
    }

    return lines.join("\n") + "\n";
  }

  // =========================================================================
  // 5. RBD EXTRACTION (TIER 1 BYTECODE SCHEMA + TIER 2 FALLBACK)
  // =========================================================================

  function formatCleanNumber(num) {
    if (!Number.isFinite(num)) return "0";
    // Avoid floating point noise like 333.70999999999998
    const rounded = Number(num.toPrecision(10));
    return String(rounded);
  }

  function extractRbdFromModelNode(rbdModelNode, resolve, tabName, projectName) {
    const rm = resolve(rbdModelNode);
    if (!rm) return null;
    const topRef = childByTag(rm, "FDXD43pkpmKenzTqtw4q");
    if (!topRef) return null;
    const topNode = resolve(topRef);
    if (!topNode || topNode.children.length === 0) return null;

    const blocks = [];
    const groups = [];
    const usedNames = new Set();
    let seqIdx = 0;

    function uniqueName(base) {
      const clean = sanitizeIdent(base, "B");
      if (!usedNames.has(clean)) {
        usedNames.add(clean);
        return clean;
      }
      let k = 2;
      while (usedNames.has(`${clean}_${k}`)) k++;
      const out = `${clean}_${k}`;
      usedNames.add(out);
      return out;
    }

    function walk(node, isRoot) {
      const r = resolve(node);
      if (!r) return null;

      // Leaf block: BlockExponential (abcde.TBaghmulxzPOSXCHYYLD) or structural match (has RATE / MEAN_TIME / DISTRIBUTION_PARAMETERS)
      const isLeaf = r.tag === "abcde.TBaghmulxzPOSXCHYYLD" ||
        r.children.some((c) => /^(DISTRIBUTION_PARAMETERS|RATE|MEAN_TIME)$/.test(textOf(c, resolve)));

      if (isLeaf) {
        const rawName = textOf(childByTag(r, "Szzuzda1Wy8znaA6m5P"), resolve) || `B${++seqIdx}`;
        const name = uniqueName(rawName);
        const failVal = parseFloat(textOf(childByTag(r, "mO9gdYnZSuJR1LmL3vFI", { noDefinedIn: true }), resolve));
        const repVal = parseFloat(textOf(childByTag(r, "FDXD43pkpmKenzTqtw4q", { noDefinedIn: true }), resolve));
        const failMode = textOf(childByTag(r, "WTptuas9ahyPDaSR0hMv"), resolve) || "RATE";
        const repMode = textOf(childByTag(r, "VBsa7jvLlYcW9ov9dulQ"), resolve) || failMode;

        let mttf = 1000;
        let mttr = 0;
        if (Number.isFinite(failVal) && failVal > 0) {
          mttf = /RATE/i.test(failMode) ? 1 / failVal : failVal;
        }
        if (Number.isFinite(repVal) && repVal > 0) {
          mttr = /RATE/i.test(repMode) ? 1 / repVal : repVal;
        }
        blocks.push({ name, mttf: formatCleanNumber(mttf), mttr: mttr > 0 ? formatCleanNumber(mttr) : "" });
        return name;
      }

      // Composite block (BlockSeries / BlockParallel)
      const childrenContainer = childByTag(r, "mO9gdYnZSuJR1LmL3vFI", { noDefinedIn: true });
      if (!childrenContainer) return null;
      const rc = resolve(childrenContainer);
      const childNames = rc.children.map((ch) => walk(ch, false)).filter(Boolean);
      if (childNames.length === 0) return null;
      if (childNames.length === 1 && !isRoot) return childNames[0];

      const cls = r.attrs.class || r.tag || "";
      const isParallel = cls === "abcde.y66BLG0O5FLS6TJEIW0" || /Parallel/i.test(cls);
      const kind = isParallel ? "parallel" : "series";
      const rawName = textOf(childByTag(r, "Szzuzda1Wy8znaA6m5P"), resolve);
      const name = uniqueName(rawName || (isRoot ? "SystemTop" : `${kind === "parallel" ? "P" : "S"}${++seqIdx}`));
      groups.push({ kind, name, children: childNames });
      return name;
    }

    const topName = walk(topNode, true);
    if (!topName || (blocks.length === 0 && groups.length === 0)) return null;

    return {
      modelType: "RBD",
      tabName: tabName || "RBD 1",
      modelName: sanitizeIdent(projectName || tabName || "RBDModel", "RBDModel"),
      blocks,
      groups,
      top: topName
    };
  }

  function buildRbdMryCode(rbd) {
    const lines = [];
    lines.push(`RBD ${rbd.modelName}{`);
    lines.push("");
    for (const b of rbd.blocks) {
      const props = [`MTTF = ${b.mttf}`];
      if (b.mttr) props.push(`MTTR = ${b.mttr}`);
      lines.push(`    block ${b.name}( ${props.join(", ")} );`);
    }
    if (rbd.groups.length > 0) {
      lines.push("");
      for (const g of rbd.groups) {
        lines.push(`    ${g.kind} ${g.name}( ${g.children.join(", ")} );`);
      }
    }
    lines.push("");
    lines.push(`    top ${rbd.top};`);
    lines.push("");
    lines.push(`    metric av = availability;`);
    lines.push("}");
    lines.push("");
    lines.push("main {");
    lines.push(`    res_av = solve(${rbd.modelName}, av);`);
    lines.push(`    println("Availability = " .. res_av);`);
    lines.push("}");
    return lines.join("\n") + "\n";
  }

  // =========================================================================
  // 6. MAIN PROJECT IMPORTER ENTRY POINT
  // =========================================================================

  function extractAllModelsFromXmlRoot(xmlRoot) {
    const resolve = createResolver(xmlRoot);
    const projectName = textOf(childByTag(xmlRoot, "FDXD43pkpmKenzTqtw4q"), resolve) || "Model";
    const mercuryVersion = textOf(childByTag(xmlRoot, "ZhtdCmZro6yfqW1YjvaY"), resolve) || "unknown";

    const models = [];
    const seenModelNodes = new Set();

    // --- A) Collect SPN tabs ---
    // Tier 1: ETxMy0IGUpk2glyvuaPz (List<ApplicationSPN>) + FWOWpURpNuQYsTRburJT (active ApplicationSPN)
    const spnTabs = [];
    const spnListEl = childByTag(xmlRoot, "ETxMy0IGUpk2glyvuaPz");
    if (spnListEl) {
      for (const tab of resolve(spnListEl).children) spnTabs.push(resolve(tab));
    }
    const activeSpnEl = childByTag(xmlRoot, "FWOWpURpNuQYsTRburJT");
    if (activeSpnEl) {
      const rAct = resolve(activeSpnEl);
      if (rAct.children.length > 0) spnTabs.push(rAct);
    }

    // Tier 2 fallback: find any child list containing tabs with "SPN" label
    if (spnTabs.length === 0) {
      for (const c of xmlRoot.children) {
        const rc = resolve(c);
        for (const sub of rc.children) {
          const rs = resolve(sub);
          if (rs.children.some((x) => /^SPN\b/i.test(textOf(x, resolve)))) {
            spnTabs.push(rs);
          }
        }
      }
    }

    for (const tab of spnTabs) {
      const tabName = textOf(childByTag(tab, "yWmtn6d2doiKX4QxaSdU"), resolve) || "SPN 1";
      let modelNode = childByTag(tab, "ZhtdCmZro6yfqW1YjvaY");
      if (!modelNode) {
        // Tier 2: pick the child element containing nested lists (the EDSPN model object)
        const candidates = tab.children.filter((c) => resolve(c).children.length >= 2);
        candidates.sort((a, b) => resolve(b).children.length - resolve(a).children.length);
        modelNode = candidates[0] || null;
      }
      if (!modelNode) continue;
      const rModel = resolve(modelNode);
      if (seenModelNodes.has(rModel)) continue;
      seenModelNodes.add(rModel);

      const spn = extractSpnFromModelNode(rModel, resolve, tabName, projectName);
      if (spn) {
        models.push({
          ...spn,
          mryCode: buildSpnMryCode(spn)
        });
      }
    }

    // --- B) Collect RBD tabs ---
    const rbdTabs = [];
    const rbdListEl = childByTag(xmlRoot, "VBsa7jvLlYcW9ov9dulQ");
    if (rbdListEl) {
      for (const tab of resolve(rbdListEl).children) rbdTabs.push(resolve(tab));
    }
    const appRbdEl = childByTag(xmlRoot, "appRBD");
    if (appRbdEl) {
      const rAct = resolve(appRbdEl);
      if (rAct.children.length > 0) rbdTabs.push(rAct);
    }

    for (const tab of rbdTabs) {
      const tabName = textOf(childByTag(tab, "FDXD43pkpmKenzTqtw4q"), resolve) || "RBD 1";
      const modelNode = childByTag(tab, "YYqi7YMkywwjRFe5Kim");
      if (!modelNode) continue;
      const rModel = resolve(modelNode);
      if (seenModelNodes.has(rModel)) continue;
      seenModelNodes.add(rModel);

      const rbd = extractRbdFromModelNode(rModel, resolve, tabName, projectName);
      if (rbd) {
        models.push({
          ...rbd,
          mryCode: buildRbdMryCode(rbd)
        });
      }
    }

    return {
      projectName,
      mercuryVersion,
      models
    };
  }

  /**
   * Main async entry point: accepts ArrayBuffer, Uint8Array, Buffer, or XML string.
   * Returns { ok, projectName, mercuryVersion, wasCompressed, entryName, models, primary, mryCode, stats, error }
   */
  async function importMercuryXml(input, options = {}) {
    try {
      const { xmlText, entryName, wasCompressed } = await extractMercuryXmlText(input);
      if (!/<com\.local\.entities\.ProjectDesdac\b|<ProjectDesdac\b/.test(xmlText.slice(0, 1200))) {
        throw new Error("O arquivo XML não parece ser um projeto do Mercury (tag raiz <com.local.entities.ProjectDesdac> não encontrada).");
      }

      const xmlRoot = parseXmlTree(xmlText);
      const extracted = extractAllModelsFromXmlRoot(xmlRoot);

      if (!extracted.models || extracted.models.length === 0) {
        throw new Error("Nenhum modelo SPN ou RBD preenchido foi encontrado neste projeto XML do Mercury (modelos CTMC/DTMC/EFM/FT puros ainda não têm editor visual no MRY Studio).");
      }

      const primary = extracted.models[0];
      let finalMry = primary.mryCode;

      // Pass through MryCore (if available) to guarantee 100% canonical AST <-> MRY 1:1 round-trip
      const Core = options.mryCore || (globalObj && globalObj.MryCore);
      if (Core && typeof Core.parseMry === "function" && typeof Core.generateMry === "function") {
        const parsedAst = Core.parseMry(finalMry);
        if (parsedAst && parsedAst.modelType) {
          finalMry = Core.generateMry(parsedAst, { includeLayoutComment: true, ensureMainBlock: true });
        }
      }

      const stats = primary.modelType === "SPN"
        ? {
          modelType: "SPN",
          places: primary.places.length,
          transitions: primary.transitions.length,
          params: primary.params.length,
          metrics: primary.metrics.length
        }
        : {
          modelType: "RBD",
          blocks: primary.blocks.length,
          groups: primary.groups.length
        };

      return {
        ok: true,
        projectName: extracted.projectName,
        mercuryVersion: extracted.mercuryVersion,
        wasCompressed,
        entryName,
        models: extracted.models,
        primary,
        mryCode: finalMry,
        stats
      };
    } catch (err) {
      return {
        ok: false,
        error: err && err.message ? err.message : String(err)
      };
    }
  }

  function isMercuryXmlFilename(filename) {
    return /\.(xml|mryx)$/i.test(String(filename || "").trim());
  }

  // =========================================================================
  // 7. DETERMINISTIC MERCURY .XML EXPORTER (AST -> XStream ProjectDesdac XML)
  // =========================================================================

  function escXml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function stripOuterParens(s) {
    let t = String(s || "").trim();
    while (t.startsWith("(") && t.endsWith(")")) {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < t.length; i++) {
        if (t[i] === "(") depth++;
        else if (t[i] === ")") {
          depth--;
          if (depth === 0 && i < t.length - 1) {
            wrapsAll = false;
            break;
          }
        }
      }
      if (!wrapsAll || depth !== 0) break;
      t = t.slice(1, -1).trim();
    }
    return t;
  }

  function findTopLevelOp(s, ops) {
    // Scan right-to-left for left-associative binary operators outside () and {}
    let paren = 0;
    let brace = 0;
    for (let i = s.length - 1; i >= 0; i--) {
      const ch = s[i];
      if (ch === ")") paren++;
      else if (ch === "(") paren--;
      else if (ch === "}") brace++;
      else if (ch === "{") brace--;
      if (paren !== 0 || brace !== 0) continue;

      for (const op of ops) {
        if (op.length === 1) {
          if (ch === op) {
            // Skip unary +/- at start or right after another operator / scientific notation 1e-5
            if ((op === "+" || op === "-") && (i === 0 || /[+\-*/(eE=<>!]/.test(s[i - 1]))) continue;
            return { idx: i, op };
          }
        } else {
          const start = i - op.length + 1;
          if (start >= 0 && s.slice(start, i + 1).toUpperCase() === op) {
            const before = start === 0 || /[\s()]/.test(s[start - 1]);
            const after = i + 1 === s.length || /[\s()]/.test(s[i + 1]);
            if (before && after) return { idx: start, op };
          }
        }
      }
    }
    return null;
  }

  function serializeIntegerValueXml(raw, ctx, indent) {
    const t = stripOuterParens(raw);
    const pad = " ".repeat(indent);
    if (t.startsWith("#")) {
      const pName = t.slice(1).trim();
      const ref = ctx.placeRefByName[pName];
      const refXml = ref ? `\n${pad}    <YYqi7YMkywwjRFe5Kim reference="${escXml(ref)}"/>` : "";
      return [
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}  <Szzuzda1Wy8znaA6m5P>`,
        `${pad}    <Szzuzda1Wy8znaA6m5P>`,
        `${pad}      <Szzuzda1Wy8znaA6m5P>${escXml(pName)}</Szzuzda1Wy8znaA6m5P>`,
        `${pad}    </Szzuzda1Wy8znaA6m5P>`,
        `${pad}  </Szzuzda1Wy8znaA6m5P>${refXml}`,
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`
      ].join("\n");
    }
    if (/^[+-]?\d+$/.test(t)) {
      return `${pad}<Szzuzda1Wy8znaA6m5P><Szzuzda1Wy8znaA6m5P>${escXml(t)}</Szzuzda1Wy8znaA6m5P></Szzuzda1Wy8znaA6m5P>`;
    }
    // IntegerParameter
    return `${pad}<YYqi7YMkywwjRFe5Kim><Szzuzda1Wy8znaA6m5P><Szzuzda1Wy8znaA6m5P>${escXml(t)}</Szzuzda1Wy8znaA6m5P></Szzuzda1Wy8znaA6m5P></YYqi7YMkywwjRFe5Kim>`;
  }

  function serializeMarkingFunctionXml(raw, ctx, indent) {
    const t = stripOuterParens(raw);
    const pad = " ".repeat(indent);
    const addSub = findTopLevelOp(t, ["+", "-"]);
    if (addSub) {
      const lhs = t.slice(0, addSub.idx).trim();
      const rhs = t.slice(addSub.idx + 1).trim();
      return [
        `${pad}<Szzuzda1Wy8znaA6m5P>`,
        serializeMarkingFunctionXml(lhs, ctx, indent + 2),
        `${pad}</Szzuzda1Wy8znaA6m5P>`,
        `${pad}<YYqi7YMkywwjRFe5Kim><YYqi7YMkywwjRFe5Kim>${escXml(addSub.op)}</YYqi7YMkywwjRFe5Kim></YYqi7YMkywwjRFe5Kim>`,
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        serializeMarkingFunctionXml(rhs, ctx, indent + 2),
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`
      ].join("\n");
    }
    const mulDiv = findTopLevelOp(t, ["*", "/"]);
    if (mulDiv) {
      const lhs = t.slice(0, mulDiv.idx).trim();
      const rhs = t.slice(mulDiv.idx + 1).trim();
      return [
        `${pad}<Szzuzda1Wy8znaA6m5P>`,
        serializeMarkingFunctionXml(lhs, ctx, indent + 2),
        `${pad}</Szzuzda1Wy8znaA6m5P>`,
        `${pad}<YYqi7YMkywwjRFe5Kim><YYqi7YMkywwjRFe5Kim>${escXml(mulDiv.op)}</YYqi7YMkywwjRFe5Kim></YYqi7YMkywwjRFe5Kim>`,
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        serializeMarkingFunctionXml(rhs, ctx, indent + 2),
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`
      ].join("\n");
    }
    return [
      `${pad}<FDXD43pkpmKenzTqtw4q>`,
      serializeIntegerValueXml(t, ctx, indent + 2),
      `${pad}</FDXD43pkpmKenzTqtw4q>`
    ].join("\n");
  }

  function serializeLogicConditionXml(raw, ctx, indent) {
    const t = stripOuterParens(raw);
    const pad = " ".repeat(indent);

    // Binary OR / AND
    const orHit = findTopLevelOp(t, ["OR"]);
    if (orHit) {
      const lhs = t.slice(0, orHit.idx).trim();
      const rhs = t.slice(orHit.idx + 2).trim();
      return [
        `${pad}<YYqi7YMkywwjRFe5Kim>`,
        serializeLogicConditionXml(lhs, ctx, indent + 2),
        `${pad}</YYqi7YMkywwjRFe5Kim>`,
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        serializeLogicConditionXml(rhs, ctx, indent + 2),
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}<FDXD43pkpmKenzTqtw4q><YYqi7YMkywwjRFe5Kim>OR</YYqi7YMkywwjRFe5Kim></FDXD43pkpmKenzTqtw4q>`
      ].join("\n");
    }
    const andHit = findTopLevelOp(t, ["AND"]);
    if (andHit) {
      const lhs = t.slice(0, andHit.idx).trim();
      const rhs = t.slice(andHit.idx + 3).trim();
      return [
        `${pad}<YYqi7YMkywwjRFe5Kim>`,
        serializeLogicConditionXml(lhs, ctx, indent + 2),
        `${pad}</YYqi7YMkywwjRFe5Kim>`,
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        serializeLogicConditionXml(rhs, ctx, indent + 2),
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}<FDXD43pkpmKenzTqtw4q><YYqi7YMkywwjRFe5Kim>AND</YYqi7YMkywwjRFe5Kim></FDXD43pkpmKenzTqtw4q>`
      ].join("\n");
    }
    if (/^NOT\b/i.test(t)) {
      const inner = t.slice(3).trim();
      return [
        `${pad}<FDXD43pkpmKenzTqtw4q><YYqi7YMkywwjRFe5Kim>NOT</YYqi7YMkywwjRFe5Kim></FDXD43pkpmKenzTqtw4q>`,
        `${pad}<ZhtdCmZro6yfqW1YjvaY>`,
        serializeLogicConditionXml(inner, ctx, indent + 2),
        `${pad}</ZhtdCmZro6yfqW1YjvaY>`
      ].join("\n");
    }

    // Comparison: <=, >=, !=, /=, ==, =, <, >
    let paren = 0;
    let cmpIdx = -1;
    let cmpOp = "";
    const cmpOps = ["<=", ">=", "!=", "/=", "==", "=", "<", ">"];
    for (let i = 0; i < t.length; i++) {
      if (t[i] === "(") paren++;
      else if (t[i] === ")") paren--;
      if (paren !== 0) continue;
      for (const op of cmpOps) {
        if (t.startsWith(op, i)) {
          cmpIdx = i;
          cmpOp = op;
          break;
        }
      }
      if (cmpIdx >= 0) break;
    }

    if (cmpIdx >= 0) {
      const lhs = t.slice(0, cmpIdx).trim();
      const rhs = t.slice(cmpIdx + cmpOp.length).trim();
      // Mercury ComparisonOperator uses "=" and "/=" (not "==" / "!=")
      const mercuryOp = cmpOp === "==" ? "=" : cmpOp === "!=" ? "/=" : cmpOp;
      return [
        `${pad}<Szzuzda1Wy8znaA6m5P>`,
        `${pad}  <Szzuzda1Wy8znaA6m5P>`,
        serializeMarkingFunctionXml(lhs, ctx, indent + 4),
        `${pad}  </Szzuzda1Wy8znaA6m5P>`,
        `${pad}  <YYqi7YMkywwjRFe5Kim><YYqi7YMkywwjRFe5Kim>${escXml(mercuryOp)}</YYqi7YMkywwjRFe5Kim></YYqi7YMkywwjRFe5Kim>`,
        `${pad}  <mO9gdYnZSuJR1LmL3vFI>`,
        serializeMarkingFunctionXml(rhs, ctx, indent + 4),
        `${pad}  </mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}</Szzuzda1Wy8znaA6m5P>`
      ].join("\n");
    }

    // Fallback tautology
    return [
      `${pad}<Szzuzda1Wy8znaA6m5P>`,
      `${pad}  <Szzuzda1Wy8znaA6m5P>`,
      serializeMarkingFunctionXml(t || "0", ctx, indent + 4),
      `${pad}  </Szzuzda1Wy8znaA6m5P>`,
      `${pad}  <YYqi7YMkywwjRFe5Kim><YYqi7YMkywwjRFe5Kim>&gt;</YYqi7YMkywwjRFe5Kim></YYqi7YMkywwjRFe5Kim>`,
      `${pad}  <mO9gdYnZSuJR1LmL3vFI>`,
      serializeMarkingFunctionXml("0", ctx, indent + 4),
      `${pad}  </mO9gdYnZSuJR1LmL3vFI>`,
      `${pad}</Szzuzda1Wy8znaA6m5P>`
    ].join("\n");
  }

  function serializeRealValueXml(raw, ctx, indent) {
    const t = stripOuterParens(raw);
    const pad = " ".repeat(indent);

    // P{ ... } -> RewItem.Szzuzda1Wy8znaA6m5P (Probability)
    const pMatch = t.match(/^P\s*\{([\s\S]+)\}$/);
    if (pMatch) {
      return [
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}  <Szzuzda1Wy8znaA6m5P>`,
        `${pad}    <Szzuzda1Wy8znaA6m5P>`,
        serializeLogicConditionXml(pMatch[1].trim(), ctx, indent + 6),
        `${pad}    </Szzuzda1Wy8znaA6m5P>`,
        `${pad}    <YYqi7YMkywwjRFe5Kim>0.0</YYqi7YMkywwjRFe5Kim>`,
        `${pad}    <mO9gdYnZSuJR1LmL3vFI>0.0</mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}  </Szzuzda1Wy8znaA6m5P>`,
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`
      ].join("\n");
    }

    // E{ ... } -> RewItem.YYqi7YMkywwjRFe5Kim (Expectation)
    const eMatch = t.match(/^E\s*\{([\s\S]+)\}$/);
    if (eMatch) {
      return [
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}  <YYqi7YMkywwjRFe5Kim>`,
        `${pad}    <Szzuzda1Wy8znaA6m5P>`,
        serializeMarkingFunctionXml(eMatch[1].trim(), ctx, indent + 6),
        `${pad}    </Szzuzda1Wy8znaA6m5P>`,
        `${pad}    <YYqi7YMkywwjRFe5Kim/>`,
        `${pad}    <mO9gdYnZSuJR1LmL3vFI>0.0</mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}  </YYqi7YMkywwjRFe5Kim>`,
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`
      ].join("\n");
    }

    // #Place or integer literal or integer parameter -> RealValue.FDXD43pkpmKenzTqtw4q (IntegerValue)
    if (t.startsWith("#") || /^[+-]?\d+$/.test(t) || ctx.intParamSet.has(t)) {
      return [
        `${pad}<FDXD43pkpmKenzTqtw4q>`,
        serializeIntegerValueXml(t, ctx, indent + 2),
        `${pad}</FDXD43pkpmKenzTqtw4q>`
      ].join("\n");
    }

    // Real constant (float / scientific)
    if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(t)) {
      return `${pad}<Szzuzda1Wy8znaA6m5P><Szzuzda1Wy8znaA6m5P>${escXml(t)}</Szzuzda1Wy8znaA6m5P></Szzuzda1Wy8znaA6m5P>`;
    }

    // RealParameter
    return `${pad}<YYqi7YMkywwjRFe5Kim><Szzuzda1Wy8znaA6m5P><Szzuzda1Wy8znaA6m5P>${escXml(t)}</Szzuzda1Wy8znaA6m5P></Szzuzda1Wy8znaA6m5P></YYqi7YMkywwjRFe5Kim>`;
  }

  function serializeExpressionXml(raw, ctx, indent) {
    const t = stripOuterParens(raw);
    const pad = " ".repeat(indent);

    const addSub = findTopLevelOp(t, ["+", "-"]);
    if (addSub) {
      const lhs = t.slice(0, addSub.idx).trim();
      const rhs = t.slice(addSub.idx + 1).trim();
      return [
        `${pad}<YYqi7YMkywwjRFe5Kim>`,
        serializeExpressionXml(lhs, ctx, indent + 2),
        `${pad}</YYqi7YMkywwjRFe5Kim>`,
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        serializeExpressionXml(rhs, ctx, indent + 2),
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}<FDXD43pkpmKenzTqtw4q><YYqi7YMkywwjRFe5Kim>${escXml(addSub.op)}</YYqi7YMkywwjRFe5Kim></FDXD43pkpmKenzTqtw4q>`
      ].join("\n");
    }

    const mulDiv = findTopLevelOp(t, ["*", "/"]);
    if (mulDiv) {
      const lhs = t.slice(0, mulDiv.idx).trim();
      const rhs = t.slice(mulDiv.idx + 1).trim();
      return [
        `${pad}<YYqi7YMkywwjRFe5Kim>`,
        serializeExpressionXml(lhs, ctx, indent + 2),
        `${pad}</YYqi7YMkywwjRFe5Kim>`,
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        serializeExpressionXml(rhs, ctx, indent + 2),
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`,
        `${pad}<FDXD43pkpmKenzTqtw4q><YYqi7YMkywwjRFe5Kim>${escXml(mulDiv.op)}</YYqi7YMkywwjRFe5Kim></FDXD43pkpmKenzTqtw4q>`
      ].join("\n");
    }

    return [
      `${pad}<Szzuzda1Wy8znaA6m5P>`,
      serializeRealValueXml(t, ctx, indent + 2),
      `${pad}</Szzuzda1Wy8znaA6m5P>`
    ].join("\n");
  }

  function parseIfElseBranches(rawExpr) {
    // Parse: IF(c1):(e1) [ELSEIF(c2):(e2) | ELSE IF(c2):(e2)]* ELSE(eN)
    const s = String(rawExpr || "").trim();
    if (!/^IF\s*\(/i.test(s)) return null;

    let pos = 0;
    const readParen = () => {
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      if (s[pos] !== "(") return null;
      const start = pos + 1;
      let depth = 0;
      while (pos < s.length) {
        if (s[pos] === "(") depth++;
        else if (s[pos] === ")") {
          depth--;
          if (depth === 0) {
            const inner = s.slice(start, pos).trim();
            pos++;
            return inner;
          }
        }
        pos++;
      }
      return null;
    };

    const branches = [];
    let elseExpr = "0";

    while (pos < s.length) {
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      const rest = s.slice(pos);
      if (/^(?:ELSE\s*IF|ELSEIF|IF)\b/i.test(rest)) {
        const m = rest.match(/^(?:ELSE\s*IF|ELSEIF|IF)\b/i);
        pos += m[0].length;
        const cond = readParen();
        while (pos < s.length && /[\s:]/.test(s[pos])) pos++;
        const thenVal = readParen();
        if (cond === null || thenVal === null) return null;
        branches.push({ cond, thenVal });
      } else if (/^ELSE\b/i.test(rest)) {
        pos += 4;
        const val = readParen();
        if (val !== null) elseExpr = val;
        break;
      } else {
        break;
      }
    }

    if (branches.length === 0) return null;
    return { branches, elseExpr };
  }

  function normalizeMercuryExprString(raw) {
    return String(raw || "")
      .trim()
      .replace(/==/g, "=")
      .replace(/!=/g, "/=");
  }

  function serializeIfElseExpressionXml(rawExpr, ctx, indent) {
    const clean = normalizeMercuryExprString(rawExpr);
    const pad = " ".repeat(indent);
    const parsed = parseIfElseBranches(clean);

    if (parsed) {
      const branchXml = parsed.branches.map((b) => [
        `${pad}  <abcde.w0ICRmEnWrLosofOMzFU>`,
        `${pad}    <Szzuzda1Wy8znaA6m5P>`,
        serializeLogicConditionXml(b.cond, ctx, indent + 6),
        `${pad}    </Szzuzda1Wy8znaA6m5P>`,
        `${pad}    <YYqi7YMkywwjRFe5Kim>`,
        serializeExpressionXml(b.thenVal, ctx, indent + 6),
        `${pad}    </YYqi7YMkywwjRFe5Kim>`,
        `${pad}  </abcde.w0ICRmEnWrLosofOMzFU>`
      ].join("\n")).join("\n");

      return [
        `${pad}<Szzuzda1Wy8znaA6m5P>`,
        branchXml,
        `${pad}</Szzuzda1Wy8znaA6m5P>`,
        `${pad}<YYqi7YMkywwjRFe5Kim>${escXml(clean)}</YYqi7YMkywwjRFe5Kim>`,
        `${pad}<mO9gdYnZSuJR1LmL3vFI>`,
        serializeExpressionXml(parsed.elseExpr, ctx, indent + 2),
        `${pad}</mO9gdYnZSuJR1LmL3vFI>`
      ].join("\n");
    }

    return [
      `${pad}<YYqi7YMkywwjRFe5Kim>${escXml(clean)}</YYqi7YMkywwjRFe5Kim>`,
      `${pad}<FDXD43pkpmKenzTqtw4q>`,
      serializeExpressionXml(clean, ctx, indent + 2),
      `${pad}</FDXD43pkpmKenzTqtw4q>`
    ].join("\n");
  }

  function buildBlankEfmXml() {
    return [
      `  <KuQjagj4MdTpQIi0Ohsd>`,
      `    <FDXD43pkpmKenzTqtw4q>`,
      `      <abcde.yEV1PPPnPtmsoikmFtK0>`,
      `        <Szzuzda1Wy8znaA6m5P>POWER</Szzuzda1Wy8znaA6m5P>`,
      `        <YYqi7YMkywwjRFe5Kim>0.0</YYqi7YMkywwjRFe5Kim>`,
      `        <mO9gdYnZSuJR1LmL3vFI>0.0</mO9gdYnZSuJR1LmL3vFI>`,
      `        <FDXD43pkpmKenzTqtw4q>0.0</FDXD43pkpmKenzTqtw4q>`,
      `        <ZhtdCmZro6yfqW1YjvaY>0.0</ZhtdCmZro6yfqW1YjvaY>`,
      `        <yWmtn6d2doiKX4QxaSdU>Infinity</yWmtn6d2doiKX4QxaSdU>`,
      `        <jbFGuZwO3YVVN4TUFxMv>100.0</jbFGuZwO3YVVN4TUFxMv>`,
      `        <EK59Mhbt1hylyRwuMSBD>0.0</EK59Mhbt1hylyRwuMSBD>`,
      `        <LCIws3JWF5lWCjhafOk>0.0</LCIws3JWF5lWCjhafOk>`,
      `        <FWOWpURpNuQYsTRburJT>0.0</FWOWpURpNuQYsTRburJT>`,
      `        <KuQjagj4MdTpQIi0Ohsd>SourcePoint</KuQjagj4MdTpQIi0Ohsd>`,
      `        <Z0WbnSGepwFh9BHWDA0g>/org/modcs/tools/efm/images/source.png</Z0WbnSGepwFh9BHWDA0g>`,
      `        <TdOCYFwdcKS9F2mYfYmM>SourcePoint</TdOCYFwdcKS9F2mYfYmM>`,
      `        <JRDmRiWeIxpdA6rhseBx>true</JRDmRiWeIxpdA6rhseBx>`,
      `      </abcde.yEV1PPPnPtmsoikmFtK0>`,
      `      <abcde.yEV1PPPnPtmsoikmFtK0>`,
      `        <Szzuzda1Wy8znaA6m5P>POWER</Szzuzda1Wy8znaA6m5P>`,
      `        <YYqi7YMkywwjRFe5Kim>0.0</YYqi7YMkywwjRFe5Kim>`,
      `        <mO9gdYnZSuJR1LmL3vFI>0.0</mO9gdYnZSuJR1LmL3vFI>`,
      `        <FDXD43pkpmKenzTqtw4q>0.0</FDXD43pkpmKenzTqtw4q>`,
      `        <ZhtdCmZro6yfqW1YjvaY>0.0</ZhtdCmZro6yfqW1YjvaY>`,
      `        <yWmtn6d2doiKX4QxaSdU>Infinity</yWmtn6d2doiKX4QxaSdU>`,
      `        <jbFGuZwO3YVVN4TUFxMv>100.0</jbFGuZwO3YVVN4TUFxMv>`,
      `        <EK59Mhbt1hylyRwuMSBD>0.0</EK59Mhbt1hylyRwuMSBD>`,
      `        <LCIws3JWF5lWCjhafOk>0.0</LCIws3JWF5lWCjhafOk>`,
      `        <FWOWpURpNuQYsTRburJT>0.0</FWOWpURpNuQYsTRburJT>`,
      `        <KuQjagj4MdTpQIi0Ohsd>TargetPoint</KuQjagj4MdTpQIi0Ohsd>`,
      `        <Z0WbnSGepwFh9BHWDA0g>/org/modcs/tools/efm/images/target.png</Z0WbnSGepwFh9BHWDA0g>`,
      `        <TdOCYFwdcKS9F2mYfYmM>TargetPoint</TdOCYFwdcKS9F2mYfYmM>`,
      `        <JRDmRiWeIxpdA6rhseBx>true</JRDmRiWeIxpdA6rhseBx>`,
      `      </abcde.yEV1PPPnPtmsoikmFtK0>`,
      `    </FDXD43pkpmKenzTqtw4q>`,
    `    <ZhtdCmZro6yfqW1YjvaY>`,
    `      <YYqi7YMkywwjRFe5Kim/>`,
    `      <mO9gdYnZSuJR1LmL3vFI/>`,
    `      <FDXD43pkpmKenzTqtw4q/>`,
    `    </ZhtdCmZro6yfqW1YjvaY>`,
    `  </KuQjagj4MdTpQIi0Ohsd>`
    ].join("\n");
  }

  function buildBlankNonSpnShellXml(opts) {
    const rbdInner = opts && opts.rbdTabXml ? opts.rbdTabXml : [
      `    <org.modcs.tools.rbd.evaluatorrbd.Szzuzda1Wy8znaA6m5P>`,
      `      <YYqi7YMkywwjRFe5Kim>`,
      `        <mO9gdYnZSuJR1LmL3vFI/>`,
      `        <FDXD43pkpmKenzTqtw4q class="abcde.TBaghmulxzPOSXCHYYLD">`,
      `          <Szzuzda1Wy8znaA6m5P>b1</Szzuzda1Wy8znaA6m5P>`,
      `          <mO9gdYnZSuJR1LmL3vFI defined-in="abcde.fRsVKai1rT1bQNjqtv8">Default</mO9gdYnZSuJR1LmL3vFI>`,
      `          <mO9gdYnZSuJR1LmL3vFI>0.0</mO9gdYnZSuJR1LmL3vFI>`,
      `          <FDXD43pkpmKenzTqtw4q>0.0</FDXD43pkpmKenzTqtw4q>`,
      `          <ZhtdCmZro6yfqW1YjvaY>0.0</ZhtdCmZro6yfqW1YjvaY>`,
      `          <yWmtn6d2doiKX4QxaSdU>false</yWmtn6d2doiKX4QxaSdU>`,
      `          <jbFGuZwO3YVVN4TUFxMv>false</jbFGuZwO3YVVN4TUFxMv>`,
      `          <KuQjagj4MdTpQIi0Ohsd>0.0</KuQjagj4MdTpQIi0Ohsd>`,
      `          <Z0WbnSGepwFh9BHWDA0g>DISTRIBUTION_PARAMETERS</Z0WbnSGepwFh9BHWDA0g>`,
      `          <sYusj2r6wxMvYMkvEV6/>`,
      `          <ETxMy0IGUpk2glyvuaPz>true</ETxMy0IGUpk2glyvuaPz>`,
      `          <JRDmRiWeIxpdA6rhseBx>true</JRDmRiWeIxpdA6rhseBx>`,
      `          <WTptuas9ahyPDaSR0hMv>TIME</WTptuas9ahyPDaSR0hMv>`,
      `          <VBsa7jvLlYcW9ov9dulQ>TIME</VBsa7jvLlYcW9ov9dulQ>`,
      `        </FDXD43pkpmKenzTqtw4q>`,
      `        <ZhtdCmZro6yfqW1YjvaY>RBDModel</ZhtdCmZro6yfqW1YjvaY>`,
      `        <yWmtn6d2doiKX4QxaSdU>2</yWmtn6d2doiKX4QxaSdU>`,
      `        <jbFGuZwO3YVVN4TUFxMv>1</jbFGuZwO3YVVN4TUFxMv>`,
      `      </YYqi7YMkywwjRFe5Kim>`,
      `      <mO9gdYnZSuJR1LmL3vFI class="abcde.YAwtbZU7szHnGtDiSBzq"/>`,
      `      <Szzuzda1Wy8znaA6m5P>`,
      `        <Szzuzda1Wy8znaA6m5P/>`,
      `        <YYqi7YMkywwjRFe5Kim serialization="custom">`,
      `          <java.beans.PropertyChangeSupport>`,
      `            <default>`,
      `              <source class="org.modcs.tools.rbd.evaluatorrbd.jbFGuZwO3YVVN4TUFxMv" reference="../../../.."/>`,
      `              <propertyChangeSupportSerializedDataVersion>2</propertyChangeSupportSerializedDataVersion>`,
      `            </default>`,
      `            <null/>`,
      `          </java.beans.PropertyChangeSupport>`,
      `        </YYqi7YMkywwjRFe5Kim>`,
      `      </Szzuzda1Wy8znaA6m5P>`,
      `      <FDXD43pkpmKenzTqtw4q>RBD 1</FDXD43pkpmKenzTqtw4q>`,
      `      <ZhtdCmZro6yfqW1YjvaY serialization="custom">`,
      `        <java.beans.PropertyChangeSupport>`,
      `          <default>`,
      `            <source class="org.modcs.tools.rbd.evaluatorrbd.Szzuzda1Wy8znaA6m5P" reference="../../../.."/>`,
      `            <propertyChangeSupportSerializedDataVersion>2</propertyChangeSupportSerializedDataVersion>`,
      `          </default>`,
      `          <null/>`,
      `        </java.beans.PropertyChangeSupport>`,
      `      </ZhtdCmZro6yfqW1YjvaY>`,
      `    </org.modcs.tools.rbd.evaluatorrbd.Szzuzda1Wy8znaA6m5P>`
    ].join("\n");

    return [
      `  <JRDmRiWeIxpdA6rhseBx>`,
      `    <abcde.mEYOIY3xEmk9aPCXobaw>`,
      `      <mO9gdYnZSuJR1LmL3vFI>`,
      `        <Szzuzda1Wy8znaA6m5P>0</Szzuzda1Wy8znaA6m5P>`,
      `        <HhsCZjrf8253pv5WNvC>0</HhsCZjrf8253pv5WNvC>`,
      `        <YYqi7YMkywwjRFe5Kim/>`,
      `        <mO9gdYnZSuJR1LmL3vFI/>`,
      `        <FDXD43pkpmKenzTqtw4q/>`,
      `        <ZhtdCmZro6yfqW1YjvaY/>`,
      `        <ZHSH4T1GhNKCPxnUfNK9/>`,
      `      </mO9gdYnZSuJR1LmL3vFI>`,
      `      <ZhtdCmZro6yfqW1YjvaY>&lt;list/&gt;</ZhtdCmZro6yfqW1YjvaY>`,
      `      <FDXD43pkpmKenzTqtw4q>CTMC 1</FDXD43pkpmKenzTqtw4q>`,
      `    </abcde.mEYOIY3xEmk9aPCXobaw>`,
      `  </JRDmRiWeIxpdA6rhseBx>`,
      `  <WTptuas9ahyPDaSR0hMv>`,
      `    <abcde.PdarTobYOpQFMTTK7au0>`,
      `      <mO9gdYnZSuJR1LmL3vFI>`,
      `        <Szzuzda1Wy8znaA6m5P/>`,
      `        <YYqi7YMkywwjRFe5Kim/>`,
      `        <mO9gdYnZSuJR1LmL3vFI/>`,
      `        <FDXD43pkpmKenzTqtw4q/>`,
      `        <HhsCZjrf8253pv5WNvC/>`,
      `        <yWmtn6d2doiKX4QxaSdU>0</yWmtn6d2doiKX4QxaSdU>`,
      `        <ZHSH4T1GhNKCPxnUfNK9>0</ZHSH4T1GhNKCPxnUfNK9>`,
      `      </mO9gdYnZSuJR1LmL3vFI>`,
      `      <ZhtdCmZro6yfqW1YjvaY>&lt;list/&gt;</ZhtdCmZro6yfqW1YjvaY>`,
      `      <FDXD43pkpmKenzTqtw4q>DTMC 1</FDXD43pkpmKenzTqtw4q>`,
      `    </abcde.PdarTobYOpQFMTTK7au0>`,
      `  </WTptuas9ahyPDaSR0hMv>`,
      `  <ZHSH4T1GhNKCPxnUfNK9>`,
      `    <abcde.abEceqaPX5ppO7HNF9g reference="../../HhsCZjrf8253pv5WNvC"/>`,
      `  </ZHSH4T1GhNKCPxnUfNK9>`,
      `  <VBsa7jvLlYcW9ov9dulQ>`,
      rbdInner,
      `  </VBsa7jvLlYcW9ov9dulQ>`,
      `  <M8ecLqaCFt54APVJ1zE8>`,
      `    <abcde.TFIpVzXyaSe4VxAqGtGr>`,
      `      <YYqi7YMkywwjRFe5Kim class="abcde.Hnfe1XidKXOayp4e45k">`,
      `        <HhsCZjrf8253pv5WNvC/>`,
      `        <Szzuzda1Wy8znaA6m5P/>`,
      `        <mO9gdYnZSuJR1LmL3vFI>false</mO9gdYnZSuJR1LmL3vFI>`,
      `        <FDXD43pkpmKenzTqtw4q>FAILURE</FDXD43pkpmKenzTqtw4q>`,
      `        <jbFGuZwO3YVVN4TUFxMv>true</jbFGuZwO3YVVN4TUFxMv>`,
      `        <EK59Mhbt1hylyRwuMSBD>false</EK59Mhbt1hylyRwuMSBD>`,
      `      </YYqi7YMkywwjRFe5Kim>`,
      `      <mO9gdYnZSuJR1LmL3vFI class="abcde.YAwtbZU7szHnGtDiSBzq"/>`,
      `      <Szzuzda1Wy8znaA6m5P><Szzuzda1Wy8znaA6m5P/></Szzuzda1Wy8znaA6m5P>`,
      `      <FDXD43pkpmKenzTqtw4q>FT 1</FDXD43pkpmKenzTqtw4q>`,
      `      <yWmtn6d2doiKX4QxaSdU serialization="custom">`,
      `        <java.beans.PropertyChangeSupport>`,
      `          <default>`,
      `            <source class="abcde.TFIpVzXyaSe4VxAqGtGr" reference="../../../.."/>`,
      `            <propertyChangeSupportSerializedDataVersion>2</propertyChangeSupportSerializedDataVersion>`,
      `          </default>`,
      `          <null/>`,
      `        </java.beans.PropertyChangeSupport>`,
      `      </yWmtn6d2doiKX4QxaSdU>`,
      `    </abcde.TFIpVzXyaSe4VxAqGtGr>`,
      `  </M8ecLqaCFt54APVJ1zE8>`,
      `  <appRBD reference="../VBsa7jvLlYcW9ov9dulQ/org.modcs.tools.rbd.evaluatorrbd.Szzuzda1Wy8znaA6m5P"/>`,
      `  <UsYc9TUun4dJb2WA6OvX serialization="custom">`,
      `    <java.beans.PropertyChangeSupport>`,
      `      <default>`,
      `        <source class="com.local.entities.ProjectDesdac" reference="../../../.."/>`,
      `        <propertyChangeSupportSerializedDataVersion>2</propertyChangeSupportSerializedDataVersion>`,
      `      </default>`,
      `      <null/>`,
      `    </java.beans.PropertyChangeSupport>`,
      `  </UsYc9TUun4dJb2WA6OvX>`,
      `  <l0o119IQ3WOFMAcJrD6C reference="../M8ecLqaCFt54APVJ1zE8/abcde.TFIpVzXyaSe4VxAqGtGr"/>`
    ].join("\n");
  }

  function exportSpnMercuryXml(ast, options = {}) {
    const modelName = sanitizeIdent(ast.modelName || "Model", "Model");
    const places = ast.places || [];
    const transitions = ast.transitions || [];
    const params = ast.parameters || [];
    const metrics = ast.metrics || [];

    // Resolve parameter values and detect INTEGER parameters (used in place tokens, priority, or static arc multiplicity)
    const paramMap = {};
    for (const p of params) paramMap[p.name] = String(p.value ?? "").trim();
    const intParamSet = new Set();
    for (const pl of places) {
      const tok = String(pl.tokens ?? "").trim();
      if (Object.prototype.hasOwnProperty.call(paramMap, tok)) intParamSet.add(tok);
    }
    for (const tr of transitions) {
      const prio = String(tr.priority ?? "").trim();
      if (Object.prototype.hasOwnProperty.call(paramMap, prio)) intParamSet.add(prio);
      for (const a of [...(tr.inputs || []), ...(tr.outputs || []), ...(tr.inhibitors || [])]) {
        const m = String(a.multiplicity ?? "").trim();
        if (Object.prototype.hasOwnProperty.call(paramMap, m)) intParamSet.add(m);
      }
    }

    // Build exact XStream absolute XPaths for Places, Transitions, and EDSPN root
    // Note: XStream unmarshals strictly top-down (backward references only), so serialize active ApplicationSPN
    // in FWOWpURpNuQYsTRburJT first, and reference it from ETxMy0IGUpk2glyvuaPz!
    const EDSPN_PATH = "/com.local.entities.ProjectDesdac/FWOWpURpNuQYsTRburJT/ZhtdCmZro6yfqW1YjvaY";
    const placeRefByName = {};
    places.forEach((pl, idx) => {
      const suffix = idx === 0 ? "" : `[${idx + 1}]`;
      placeRefByName[pl.name] = `${EDSPN_PATH}/jbFGuZwO3YVVN4TUFxMv/abcde.A2MdclfIIoMRhyjDBH22${suffix}`;
    });

    // Compute XStream tag counts for Transition XPaths (TransitionExponential vs TransitionImmediate have distinct tags!)
    let timedCount = 0;
    let immCount = 0;
    const transRefByIdx = [];
    transitions.forEach((tr, idx) => {
      const isImm = tr.kind === "immediate";
      if (isImm) {
        immCount++;
        const suffix = immCount === 1 ? "" : `[${immCount}]`;
        transRefByIdx[idx] = `${EDSPN_PATH}/LCIws3JWF5lWCjhafOk/abcde.s8jXmKxOtmi7wz3cqMfS${suffix}`;
      } else {
        timedCount++;
        const suffix = timedCount === 1 ? "" : `[${timedCount}]`;
        transRefByIdx[idx] = `${EDSPN_PATH}/LCIws3JWF5lWCjhafOk/abcde.D0ykUwKwqzv341NC8ghj${suffix}`;
      }
    });

    // Normalize coordinates from MRY Studio canvas pixels -> Mercury inches (150 px/inch)
    const rawPositions = options.positions || (ast.layout && ast.layout.nodes) || {};
    const getPos = (kind, name, fallbackIdx) => {
      const key = `${kind}:${name}`;
      if (rawPositions[key] && Number.isFinite(rawPositions[key].x)) {
        return { x: rawPositions[key].x, y: rawPositions[key].y };
      }
      if (Array.isArray(rawPositions[name]) && rawPositions[name].length >= 2) {
        return { x: Number(rawPositions[name][0]), y: Number(rawPositions[name][1]) };
      }
      const col = fallbackIdx % 6;
      const row = Math.floor(fallbackIdx / 6);
      return { x: 140 + col * 190, y: 120 + row * 150 };
    };

    const allPts = [];
    places.forEach((pl, idx) => allPts.push(getPos("P", pl.name, idx)));
    transitions.forEach((tr, idx) => allPts.push(getPos("T", tr.name, places.length + idx)));
    let minX = Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of allPts) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxY = 400; }

    // Reverse the 1.35x breathing factor on export so coordinates round-trip tightly in Mercury GUI
    const INV_SCALE = 1 / 1.35;
    const toMercuryPx = (pt) => ({
      px: Math.round((pt.x - minX) * INV_SCALE + 90),
      py: Math.round((pt.y - minY) * INV_SCALE + 80)
    });

    const ctx = { placeRefByName, intParamSet, paramMap };

    // 1) Places XML + Labels
    const labelXmls = [];
    const placeXmls = places.map((pl, idx) => {
      const pt = toMercuryPx(getPos("P", pl.name, idx));
      const inX = pt.px / MERCURY_DPI_SCALE;
      const inY = pt.py / MERCURY_DPI_SCALE;
      const tokStr = String(pl.tokens ?? "0").trim() || "0";
      let numTok = 0;
      if (/^\d+$/.test(tokStr)) numTok = parseInt(tokStr, 10);
      else if (Object.prototype.hasOwnProperty.call(paramMap, tokStr)) {
        const parsedVal = parseInt(paramMap[tokStr], 10);
        if (Number.isFinite(parsedVal)) numTok = parsedVal;
      }

      labelXmls.push([
        `          <abcde.Xii9lKUsPozVtyjSrf8u>`,
        `            <Szzuzda1Wy8znaA6m5P>${escXml(pl.name)}</Szzuzda1Wy8znaA6m5P>`,
        `            <YYqi7YMkywwjRFe5Kim class="java.awt.geom.Point2D$Double"><x>${inX}</x><y>${inY + 0.34}</y></YYqi7YMkywwjRFe5Kim>`,
        `            <HhsCZjrf8253pv5WNvC>${Math.max(36, pl.name.length * 7.2)}</HhsCZjrf8253pv5WNvC>`,
        `            <ZHSH4T1GhNKCPxnUfNK9>18.0</ZHSH4T1GhNKCPxnUfNK9>`,
        `          </abcde.Xii9lKUsPozVtyjSrf8u>`
      ].join("\n"));

      return [
        `          <abcde.A2MdclfIIoMRhyjDBH22>`,
        `            <Szzuzda1Wy8znaA6m5P>${escXml(pl.name)}</Szzuzda1Wy8znaA6m5P>`,
        `            <YYqi7YMkywwjRFe5Kim>${numTok}</YYqi7YMkywwjRFe5Kim>`,
        `            <mO9gdYnZSuJR1LmL3vFI>${escXml(tokStr)}</mO9gdYnZSuJR1LmL3vFI>`,
        `            <FDXD43pkpmKenzTqtw4q class="java.awt.geom.Point2D$Double"><x>${inX}</x><y>${inY}</y></FDXD43pkpmKenzTqtw4q>`,
        `            <ZhtdCmZro6yfqW1YjvaY class="java.awt.Point"><x>${pt.px}</x><y>${pt.py}</y></ZhtdCmZro6yfqW1YjvaY>`,
        `            <yWmtn6d2doiKX4QxaSdU reference="${escXml(EDSPN_PATH)}"/>`,
        `            <jbFGuZwO3YVVN4TUFxMv>${escXml(tokStr)}</jbFGuZwO3YVVN4TUFxMv>`,
        `            <EK59Mhbt1hylyRwuMSBD></EK59Mhbt1hylyRwuMSBD>`,
        `          </abcde.A2MdclfIIoMRhyjDBH22>`
      ].join("\n");
    });

    // Helper for Arc XML (ArcInput / ArcOutput / ArcInhibitor)
    const buildArcXml = (arc, arcClass, transRef, transClass) => {
      const placeRef = placeRefByName[arc.place];
      if (!placeRef) return "";
      const mRaw = String(arc.multiplicity ?? "1").trim() || "1";
      const isSimpleInt = /^\d+$/.test(mRaw);
      const staticWeight = isSimpleInt ? parseInt(mRaw, 10) : 1;
      const ieXml = !isSimpleInt
        ? [
          `              <Szzuzda1Wy8znaA6m5P>`,
          serializeIfElseExpressionXml(mRaw, ctx, 16),
          `              </Szzuzda1Wy8znaA6m5P>`
        ].join("\n")
        : "";
      return [
        `            <${arcClass}>`,
        `              <Szzuzda1Wy8znaA6m5P defined-in="abcde.TdOCYFwdcKS9F2mYfYmM">12</Szzuzda1Wy8znaA6m5P>`,
        `              <YYqi7YMkywwjRFe5Kim reference="${escXml(placeRef)}"/>`,
        `              <mO9gdYnZSuJR1LmL3vFI>${staticWeight}</mO9gdYnZSuJR1LmL3vFI>`,
        `              <FDXD43pkpmKenzTqtw4q class="${transClass}" reference="${escXml(transRef)}"/>`,
        ieXml,
        `            </${arcClass}>`
      ].filter(Boolean).join("\n");
    };

    // Helper for RandomVariateGenerator XML
    const buildRvgXml = (tr) => {
      const isStructured = Boolean(tr.isStructuredDelay && tr.delayType && !/^Exponential$/i.test(tr.delayType));
      const distName = isStructured ? tr.delayType : "Exponential";
      const rvgClass = `org.modcs.tools.spn.simulator.randomvariates.${distName}RandomVariateGenerator`;
      const paramEntries = isStructured && Array.isArray(tr.delayParams) && tr.delayParams.length > 0
        ? tr.delayParams.map((p) => ({ key: p.key.replace(/_/g, " "), value: String(p.value ?? "1.0").trim() }))
        : [{ key: "Mean delay", value: String(tr.delayExpr || "1.0").trim() }];

      const entriesXml = paramEntries.map((pe) => {
        const val = pe.value.replace(/^["']|["']$/g, "").trim();
        const isPureNumber = /^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(val);
        if (isPureNumber) {
          return [
            `                <entry>`,
            `                  <string>${escXml(pe.key)}</string>`,
            `                  <org.modcs.tools.spn.simulator.randomvariates.DefaulRandomParameterProvider>`,
            `                    <Szzuzda1Wy8znaA6m5P>${parseFloat(val)}</Szzuzda1Wy8znaA6m5P>`,
            `                  </org.modcs.tools.spn.simulator.randomvariates.DefaulRandomParameterProvider>`,
            `                </entry>`
          ].join("\n");
        }
        return [
          `                <entry>`,
          `                  <string>${escXml(pe.key)}</string>`,
          `                  <org.modcs.tools.spn.simulator.randomvariates.ExpressionRandomParameterProvider>`,
          `                    <Szzuzda1Wy8znaA6m5P>`,
          serializeIfElseExpressionXml(val, ctx, 22),
          `                    </Szzuzda1Wy8znaA6m5P>`,
          `                  </org.modcs.tools.spn.simulator.randomvariates.ExpressionRandomParameterProvider>`,
          `                </entry>`
        ].join("\n");
      }).join("\n");

      const keysXml = paramEntries.map((pe) => `                <string>${escXml(pe.key)}</string>`).join("\n");
      const defaultsXml = paramEntries.map(() => `                <double>0.0</double>`).join("\n");

      return [
        `            <Szzuzda1Wy8znaA6m5P class="${rvgClass}">`,
        `              <YYqi7YMkywwjRFe5Kim>`,
        entriesXml,
        `              </YYqi7YMkywwjRFe5Kim>`,
        `              <mO9gdYnZSuJR1LmL3vFI>`,
        keysXml,
        `              </mO9gdYnZSuJR1LmL3vFI>`,
        `              <Szzuzda1Wy8znaA6m5P reference="../mO9gdYnZSuJR1LmL3vFI"/>`,
        `              <ZhtdCmZro6yfqW1YjvaY>`,
        defaultsXml,
        `              </ZhtdCmZro6yfqW1YjvaY>`,
        `            </Szzuzda1Wy8znaA6m5P>`
      ].join("\n");
    };

    // 2) Transitions XML + Labels
    const transXmls = transitions.map((tr, idx) => {
      const isImm = tr.kind === "immediate";
      const transClass = isImm ? "abcde.s8jXmKxOtmi7wz3cqMfS" : "abcde.D0ykUwKwqzv341NC8ghj";
      const transRef = transRefByIdx[idx];
      const pt = toMercuryPx(getPos("T", tr.name, places.length + idx));
      const inX = pt.px / MERCURY_DPI_SCALE;
      const inY = pt.py / MERCURY_DPI_SCALE;

      labelXmls.push([
        `          <abcde.Xii9lKUsPozVtyjSrf8u>`,
        `            <Szzuzda1Wy8znaA6m5P>${escXml(tr.name)}</Szzuzda1Wy8znaA6m5P>`,
        `            <YYqi7YMkywwjRFe5Kim class="java.awt.geom.Point2D$Double"><x>${inX}</x><y>${inY + 0.36}</y></YYqi7YMkywwjRFe5Kim>`,
        `            <HhsCZjrf8253pv5WNvC>${Math.max(36, tr.name.length * 7.2)}</HhsCZjrf8253pv5WNvC>`,
        `            <ZHSH4T1GhNKCPxnUfNK9>18.0</ZHSH4T1GhNKCPxnUfNK9>`,
        `          </abcde.Xii9lKUsPozVtyjSrf8u>`
      ].join("\n"));

      const serverEnum = /infinite/i.test(tr.serverType || "") ? "INFINITY_SERVER" : "SINGLE_SERVER";
      const inXml = (tr.inputs || []).map((a) => buildArcXml(a, "abcde.DW9DPfrq2u1ZZdUfrvqA", transRef, transClass)).filter(Boolean).join("\n");
      const outXml = (tr.outputs || []).map((a) => buildArcXml(a, "abcde.PZevL9oYvuu91svdaxo", transRef, transClass)).filter(Boolean).join("\n");
      const inhXml = (tr.inhibitors || []).map((a) => buildArcXml(a, "abcde.RwrQ57wjZqQaBWp0wIU", transRef, transClass)).filter(Boolean).join("\n");

      const prioInt = parseInt(tr.priority, 10);
      const prioVal = Number.isFinite(prioInt) && prioInt > 0 ? prioInt : 1;
      const guardStr = tr.guard ? normalizeMercuryExprString(tr.guard) : "";

      if (isImm) {
        const wRaw = String(tr.weight ?? "1.0").trim() || "1.0";
        const wNum = parseFloat(wRaw);
        const wNumeric = Number.isFinite(wNum) ? wNum : 1.0;
        const guardObjXml = guardStr
          ? `            <FDXD43pkpmKenzTqtw4q>\n${serializeLogicConditionXml(guardStr, ctx, 14)}\n            </FDXD43pkpmKenzTqtw4q>`
          : "";
        const weightIfXml = !Number.isFinite(wNum)
          ? `            <ZhtdCmZro6yfqW1YjvaY>\n${serializeIfElseExpressionXml(wRaw, ctx, 14)}\n            </ZhtdCmZro6yfqW1YjvaY>`
          : "";
        return [
          `          <abcde.s8jXmKxOtmi7wz3cqMfS>`,
          `            <Szzuzda1Wy8znaA6m5P defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">${escXml(tr.name)}</Szzuzda1Wy8znaA6m5P>`,
          `            <YYqi7YMkywwjRFe5Kim defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">SINGLE_SERVER</YYqi7YMkywwjRFe5Kim>`,
          `            <mO9gdYnZSuJR1LmL3vFI defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">RACE_WITH_ENABLING_MEMORY</mO9gdYnZSuJR1LmL3vFI>`,
          `            <FDXD43pkpmKenzTqtw4q defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">false</FDXD43pkpmKenzTqtw4q>`,
          `            <yWmtn6d2doiKX4QxaSdU defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">${inXml ? "\n" + inXml + "\n            " : ""}</yWmtn6d2doiKX4QxaSdU>`,
          `            <jbFGuZwO3YVVN4TUFxMv>${outXml ? "\n" + outXml + "\n            " : ""}</jbFGuZwO3YVVN4TUFxMv>`,
          inhXml ? `            <EK59Mhbt1hylyRwuMSBD>\n${inhXml}\n            </EK59Mhbt1hylyRwuMSBD>` : `            <EK59Mhbt1hylyRwuMSBD/>`,
          `            <LCIws3JWF5lWCjhafOk class="java.awt.geom.Point2D$Double"><x>${inX}</x><y>${inY}</y></LCIws3JWF5lWCjhafOk>`,
          `            <KuQjagj4MdTpQIi0Ohsd>10.0</KuQjagj4MdTpQIi0Ohsd>`,
          `            <Z0WbnSGepwFh9BHWDA0g>40.0</Z0WbnSGepwFh9BHWDA0g>`,
          `            <TdOCYFwdcKS9F2mYfYmM>0</TdOCYFwdcKS9F2mYfYmM>`,
          `            <Szzuzda1Wy8znaA6m5P>${prioVal}</Szzuzda1Wy8znaA6m5P>`,
          !Number.isFinite(wNum) ? `            <YYqi7YMkywwjRFe5Kim>${escXml(wRaw)}</YYqi7YMkywwjRFe5Kim>` : "",
          `            <mO9gdYnZSuJR1LmL3vFI>${wNumeric}</mO9gdYnZSuJR1LmL3vFI>`,
          guardObjXml,
          weightIfXml,
          guardStr ? `            <yWmtn6d2doiKX4QxaSdU>${escXml(guardStr)}</yWmtn6d2doiKX4QxaSdU>` : "",
          `          </abcde.s8jXmKxOtmi7wz3cqMfS>`
        ].filter(Boolean).join("\n");
      }

      const guardObjXml = guardStr
        ? `            <mO9gdYnZSuJR1LmL3vFI>\n${serializeLogicConditionXml(guardStr, ctx, 14)}\n            </mO9gdYnZSuJR1LmL3vFI>`
        : "";
      return [
        `          <abcde.D0ykUwKwqzv341NC8ghj>`,
        `            <Szzuzda1Wy8znaA6m5P defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">${escXml(tr.name)}</Szzuzda1Wy8znaA6m5P>`,
        `            <YYqi7YMkywwjRFe5Kim defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">${serverEnum}</YYqi7YMkywwjRFe5Kim>`,
        `            <mO9gdYnZSuJR1LmL3vFI defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">RACE_WITH_ENABLING_MEMORY</mO9gdYnZSuJR1LmL3vFI>`,
        `            <FDXD43pkpmKenzTqtw4q defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">false</FDXD43pkpmKenzTqtw4q>`,
        `            <ZhtdCmZro6yfqW1YjvaY defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ"/>`,
        `            <yWmtn6d2doiKX4QxaSdU defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">${inXml ? "\n" + inXml + "\n            " : ""}</yWmtn6d2doiKX4QxaSdU>`,
        `            <jbFGuZwO3YVVN4TUFxMv>${outXml ? "\n" + outXml + "\n            " : ""}</jbFGuZwO3YVVN4TUFxMv>`,
        inhXml ? `            <EK59Mhbt1hylyRwuMSBD>\n${inhXml}\n            </EK59Mhbt1hylyRwuMSBD>` : `            <EK59Mhbt1hylyRwuMSBD/>`,
        `            <LCIws3JWF5lWCjhafOk class="java.awt.geom.Point2D$Double"><x>${inX}</x><y>${inY}</y></LCIws3JWF5lWCjhafOk>`,
        `            <KuQjagj4MdTpQIi0Ohsd>20.0</KuQjagj4MdTpQIi0Ohsd>`,
        `            <Z0WbnSGepwFh9BHWDA0g>40.0</Z0WbnSGepwFh9BHWDA0g>`,
        `            <TdOCYFwdcKS9F2mYfYmM>0</TdOCYFwdcKS9F2mYfYmM>`,
        buildRvgXml(tr),
        guardObjXml,
        `            <FDXD43pkpmKenzTqtw4q>${escXml(guardStr)}</FDXD43pkpmKenzTqtw4q>`,
        `            <ZhtdCmZro6yfqW1YjvaY>${prioVal}</ZhtdCmZro6yfqW1YjvaY>`,
        `          </abcde.D0ykUwKwqzv341NC8ghj>`
      ].filter(Boolean).join("\n");
    });

    // 3) Metrics (RewardMeasure) & Parameters (Definition) positioned neatly below diagram
    const baseRowIn = ((maxY - minY) * INV_SCALE + 170) / MERCURY_DPI_SCALE;
    const paramXmls = params.map((p, idx) => {
      const pType = intParamSet.has(p.name) ? "INTEGER" : "DOUBLE";
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const px = 0.55 + col * 3.0;
      const py = baseRowIn + row * 0.22;
      return [
        `          <abcde.jUXk7RQuOGb3SdQtr4pr>`,
        `            <Szzuzda1Wy8znaA6m5P>${escXml(p.name)}</Szzuzda1Wy8znaA6m5P>`,
        `            <YYqi7YMkywwjRFe5Kim>${pType}</YYqi7YMkywwjRFe5Kim>`,
        `            <mO9gdYnZSuJR1LmL3vFI>${escXml(String(p.value ?? "0").trim())}</mO9gdYnZSuJR1LmL3vFI>`,
        `            <FDXD43pkpmKenzTqtw4q class="java.awt.geom.Point2D$Double"><x>${px}</x><y>${py}</y></FDXD43pkpmKenzTqtw4q>`,
        `            <ZhtdCmZro6yfqW1YjvaY/>`,
        `          </abcde.jUXk7RQuOGb3SdQtr4pr>`
      ].join("\n");
    });

    const metricStartIn = baseRowIn + Math.ceil(params.length / 2) * 0.22 + 0.35;
    const metricXmls = metrics.map((m, idx) => {
      const mExpr = normalizeMercuryExprString(m.expression || m.raw || "");
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const mx = 0.55 + col * 3.0;
      const my = metricStartIn + row * 0.22;
      return [
        `          <abcde.EUvYgVl5kneaSPSsWHDb>`,
        `            <Szzuzda1Wy8znaA6m5P>${escXml(m.name)}</Szzuzda1Wy8znaA6m5P>`,
        `            <YYqi7YMkywwjRFe5Kim>`,
        serializeExpressionXml(mExpr, ctx, 14),
        `            </YYqi7YMkywwjRFe5Kim>`,
        `            <mO9gdYnZSuJR1LmL3vFI>${escXml(mExpr)}</mO9gdYnZSuJR1LmL3vFI>`,
        `            <FDXD43pkpmKenzTqtw4q>0.0</FDXD43pkpmKenzTqtw4q>`,
        `            <ZhtdCmZro6yfqW1YjvaY class="java.awt.geom.Point2D$Double"><x>${mx}</x><y>${my}</y></ZhtdCmZro6yfqW1YjvaY>`,
        `          </abcde.EUvYgVl5kneaSPSsWHDb>`
      ].join("\n");
    });

    return [
      `<com.local.entities.ProjectDesdac>`,
      `  <mO9gdYnZSuJR1LmL3vFI>true</mO9gdYnZSuJR1LmL3vFI>`,
      `  <FDXD43pkpmKenzTqtw4q>${escXml(modelName)}</FDXD43pkpmKenzTqtw4q>`,
      `  <ZhtdCmZro6yfqW1YjvaY>6.2</ZhtdCmZro6yfqW1YjvaY>`,
      `  <FWOWpURpNuQYsTRburJT>`,
      `    <ZhtdCmZro6yfqW1YjvaY>`,
      `      <Szzuzda1Wy8znaA6m5P>${places.length}</Szzuzda1Wy8znaA6m5P>`,
      `      <YYqi7YMkywwjRFe5Kim>${transitions.length}</YYqi7YMkywwjRFe5Kim>`,
      `      <mO9gdYnZSuJR1LmL3vFI>0</mO9gdYnZSuJR1LmL3vFI>`,
      `      <FDXD43pkpmKenzTqtw4q>${metrics.length}</FDXD43pkpmKenzTqtw4q>`,
      `      <ZhtdCmZro6yfqW1YjvaY>${params.length}</ZhtdCmZro6yfqW1YjvaY>`,
      `      <HhsCZjrf8253pv5WNvC>0</HhsCZjrf8253pv5WNvC>`,
      `      <jbFGuZwO3YVVN4TUFxMv>`,
      placeXmls.join("\n"),
      `      </jbFGuZwO3YVVN4TUFxMv>`,
      `      <EK59Mhbt1hylyRwuMSBD/>`,
      `      <LCIws3JWF5lWCjhafOk>`,
      transXmls.join("\n"),
      `      </LCIws3JWF5lWCjhafOk>`,
      `      <FWOWpURpNuQYsTRburJT>`,
      labelXmls.join("\n"),
      `      </FWOWpURpNuQYsTRburJT>`,
      `      <KuQjagj4MdTpQIi0Ohsd>`,
      metricXmls.join("\n"),
      `      </KuQjagj4MdTpQIi0Ohsd>`,
      `      <Z0WbnSGepwFh9BHWDA0g>`,
      paramXmls.join("\n"),
      `      </Z0WbnSGepwFh9BHWDA0g>`,
      `      <ZHSH4T1GhNKCPxnUfNK9/>`,
      `    </ZhtdCmZro6yfqW1YjvaY>`,
      `    <yWmtn6d2doiKX4QxaSdU>SPN 1</yWmtn6d2doiKX4QxaSdU>`,
      `  </FWOWpURpNuQYsTRburJT>`,
      buildBlankEfmXml(),
      `  <Z0WbnSGepwFh9BHWDA0g/>`,
      `  <TdOCYFwdcKS9F2mYfYmM/>`,
      `  <HhsCZjrf8253pv5WNvC>`,
      `    <fDk4K6eOk0slPfSPzYgs>`,
      `      <HhsCZjrf8253pv5WNvC>`,
      `        <abcde.GMiel4SEoP6xamQUUZVb>`,
      `          <HhsCZjrf8253pv5WNvC>Init</HhsCZjrf8253pv5WNvC>`,
      `          <ZHSH4T1GhNKCPxnUfNK9>`,
      `            <abcde.tdBGd9gwOvzUfMu3kmAQ>`,
      `              <Szzuzda1Wy8znaA6m5P>12</Szzuzda1Wy8znaA6m5P>`,
      `              <HhsCZjrf8253pv5WNvC reference="../../.."/>`,
      `              <ZHSH4T1GhNKCPxnUfNK9 reference="../../.."/>`,
      `              <fDk4K6eOk0slPfSPzYgs>1.0</fDk4K6eOk0slPfSPzYgs>`,
      `            </abcde.tdBGd9gwOvzUfMu3kmAQ>`,
      `          </ZHSH4T1GhNKCPxnUfNK9>`,
      `          <fDk4K6eOk0slPfSPzYgs>`,
      `            <abcde.tdBGd9gwOvzUfMu3kmAQ reference="../../ZHSH4T1GhNKCPxnUfNK9/abcde.tdBGd9gwOvzUfMu3kmAQ"/>`,
      `          </fDk4K6eOk0slPfSPzYgs>`,
      `          <ugfrhTuaOrL7RE6r5FKR>0.0</ugfrhTuaOrL7RE6r5FKR>`,
      `          <s9hP4ty4c8XbALxkbd6>true</s9hP4ty4c8XbALxkbd6>`,
      `        </abcde.GMiel4SEoP6xamQUUZVb>`,
      `      </HhsCZjrf8253pv5WNvC>`,
      `      <ZHSH4T1GhNKCPxnUfNK9/>`,
      `      <fDk4K6eOk0slPfSPzYgs/>`,
      `    </fDk4K6eOk0slPfSPzYgs>`,
      `    <ugfrhTuaOrL7RE6r5FKR>ET 1</ugfrhTuaOrL7RE6r5FKR>`,
      `    <s9hP4ty4c8XbALxkbd6>&lt;mxGraphModel&gt;&lt;root&gt;&lt;mxCell id="0"/&gt;&lt;mxCell id="1" parent="0"&gt;&lt;mxGeometry as="geometry" height="50.0" width="60.0" y="-2.958984375"/&gt;&lt;/mxCell&gt;&lt;mxCell id="2" parent="1" style="shape=rectangle;strokeWidth=2;verticalLabelPosition=bottom;horizontalLabelPosition=center;fillColor=#FFFFFF;strokeColor=#000000;" value="Init" vertex="1"&gt;&lt;mxGeometry as="geometry" height="30.0" width="40.0" x="20.0" y="20.0"/&gt;&lt;/mxCell&gt;&lt;/root&gt;&lt;/mxGraphModel&gt;</s9hP4ty4c8XbALxkbd6>`,
      `  </HhsCZjrf8253pv5WNvC>`,
      `  <ETxMy0IGUpk2glyvuaPz>`,
      `    <abcde.hDGieznhZjSwv9C0Wu2I reference="../../FWOWpURpNuQYsTRburJT"/>`,
      `  </ETxMy0IGUpk2glyvuaPz>`,
      buildBlankNonSpnShellXml(),
      `</com.local.entities.ProjectDesdac>`
    ].join("\n") + "\n";
  }

  function exportRbdMercuryXml(ast) {
    const modelName = sanitizeIdent(ast.modelName || "RBDModel", "RBDModel");
    const paramMap = {};
    for (const p of ast.parameters || []) paramMap[p.name] = parseFloat(p.value);

    const resolveNum = (raw, fallback) => {
      const s = String(raw ?? "").trim();
      if (!s) return fallback;
      if (Object.prototype.hasOwnProperty.call(paramMap, s) && Number.isFinite(paramMap[s])) return paramMap[s];
      const n = parseFloat(s);
      return Number.isFinite(n) ? n : fallback;
    };

    const blockMap = {};
    for (const b of ast.blocks || []) blockMap[b.name] = b;
    const groupMap = {};
    for (const g of ast.groups || []) groupMap[g.name] = g;

    const topName = ast.top || (ast.groups && ast.groups.length > 0 ? ast.groups[ast.groups.length - 1].name : (ast.blocks && ast.blocks[0] ? ast.blocks[0].name : "b1"));

    function buildRbdNodeXml(name, tagName, parentRef, parentClass, indent) {
      const pad = " ".repeat(indent);
      const b = blockMap[name];
      const g = groupMap[name];

      if (b) {
        const mttf = resolveNum(b.mttf, 1000);
        const mttr = resolveNum(b.mttr, 0);
        const failRate = mttf > 0 ? 1 / mttf : 0;
        const repRate = mttr > 0 ? 1 / mttr : 0;
        const openTag = tagName === "FDXD43pkpmKenzTqtw4q"
          ? `<FDXD43pkpmKenzTqtw4q class="abcde.TBaghmulxzPOSXCHYYLD">`
          : `<abcde.TBaghmulxzPOSXCHYYLD>`;
        const closeTag = tagName === "FDXD43pkpmKenzTqtw4q" ? `</FDXD43pkpmKenzTqtw4q>` : `</abcde.TBaghmulxzPOSXCHYYLD>`;
        const parentXml = parentRef ? `\n${pad}  <YYqi7YMkywwjRFe5Kim class="${parentClass}" reference="${escXml(parentRef)}"/>` : "";
        return [
          `${pad}${openTag}`,
          `${pad}  <Szzuzda1Wy8znaA6m5P>${escXml(b.name)}</Szzuzda1Wy8znaA6m5P>${parentXml}`,
          `${pad}  <mO9gdYnZSuJR1LmL3vFI defined-in="abcde.fRsVKai1rT1bQNjqtv8">Default</mO9gdYnZSuJR1LmL3vFI>`,
          `${pad}  <mO9gdYnZSuJR1LmL3vFI>${failRate}</mO9gdYnZSuJR1LmL3vFI>`,
          `${pad}  <FDXD43pkpmKenzTqtw4q>${repRate}</FDXD43pkpmKenzTqtw4q>`,
          `${pad}  <ZhtdCmZro6yfqW1YjvaY>0.0</ZhtdCmZro6yfqW1YjvaY>`,
          `${pad}  <yWmtn6d2doiKX4QxaSdU>${failRate > 0 ? "true" : "false"}</yWmtn6d2doiKX4QxaSdU>`,
          `${pad}  <jbFGuZwO3YVVN4TUFxMv>${repRate > 0 ? "true" : "false"}</jbFGuZwO3YVVN4TUFxMv>`,
          `${pad}  <KuQjagj4MdTpQIi0Ohsd>${failRate}</KuQjagj4MdTpQIi0Ohsd>`,
          `${pad}  <Z0WbnSGepwFh9BHWDA0g>DISTRIBUTION_PARAMETERS</Z0WbnSGepwFh9BHWDA0g>`,
          `${pad}  <sYusj2r6wxMvYMkvEV6/>`,
          `${pad}  <ETxMy0IGUpk2glyvuaPz>true</ETxMy0IGUpk2glyvuaPz>`,
          `${pad}  <JRDmRiWeIxpdA6rhseBx>true</JRDmRiWeIxpdA6rhseBx>`,
          `${pad}  <WTptuas9ahyPDaSR0hMv>RATE</WTptuas9ahyPDaSR0hMv>`,
          `${pad}  <VBsa7jvLlYcW9ov9dulQ>RATE</VBsa7jvLlYcW9ov9dulQ>`,
          `${pad}${closeTag}`
        ].join("\n");
      }

      if (g) {
        const cls = g.kind === "parallel" ? "abcde.y66BLG0O5FLS6TJEIW0" : "abcde.VtJlxMVGbWiWFXjLa9Z";
        const openTag = tagName === "FDXD43pkpmKenzTqtw4q"
          ? `<FDXD43pkpmKenzTqtw4q class="${cls}">`
          : `<${cls}>`;
        const closeTag = tagName === "FDXD43pkpmKenzTqtw4q" ? `</FDXD43pkpmKenzTqtw4q>` : `</${cls}>`;
        const parentXml = parentRef ? `\n${pad}  <YYqi7YMkywwjRFe5Kim class="${parentClass}" reference="${escXml(parentRef)}"/>` : "";
        const childrenXml = (g.children || []).map((ch) => buildRbdNodeXml(ch, "child", "../../..", cls, indent + 4)).filter(Boolean).join("\n");
        return [
          `${pad}${openTag}`,
          `${pad}  <Szzuzda1Wy8znaA6m5P>${escXml(g.name)}</Szzuzda1Wy8znaA6m5P>${parentXml}`,
          `${pad}  <mO9gdYnZSuJR1LmL3vFI defined-in="abcde.fRsVKai1rT1bQNjqtv8">Default</mO9gdYnZSuJR1LmL3vFI>`,
          `${pad}  <mO9gdYnZSuJR1LmL3vFI>`,
          childrenXml,
          `${pad}  </mO9gdYnZSuJR1LmL3vFI>`,
          `${pad}${closeTag}`
        ].join("\n");
      }
      return "";
    }

    const rbdTabXml = [
      `    <org.modcs.tools.rbd.evaluatorrbd.Szzuzda1Wy8znaA6m5P>`,
      `      <YYqi7YMkywwjRFe5Kim>`,
      `        <mO9gdYnZSuJR1LmL3vFI/>`,
      buildRbdNodeXml(topName, "FDXD43pkpmKenzTqtw4q", null, null, 8),
      `        <ZhtdCmZro6yfqW1YjvaY>${escXml(modelName)}</ZhtdCmZro6yfqW1YjvaY>`,
      `        <yWmtn6d2doiKX4QxaSdU>2</yWmtn6d2doiKX4QxaSdU>`,
      `        <jbFGuZwO3YVVN4TUFxMv>1</jbFGuZwO3YVVN4TUFxMv>`,
      `      </YYqi7YMkywwjRFe5Kim>`,
      `      <mO9gdYnZSuJR1LmL3vFI class="abcde.YAwtbZU7szHnGtDiSBzq"/>`,
      `      <Szzuzda1Wy8znaA6m5P>`,
      `        <Szzuzda1Wy8znaA6m5P/>`,
      `        <YYqi7YMkywwjRFe5Kim serialization="custom">`,
      `          <java.beans.PropertyChangeSupport>`,
      `            <default>`,
      `              <source class="org.modcs.tools.rbd.evaluatorrbd.jbFGuZwO3YVVN4TUFxMv" reference="../../../.."/>`,
      `              <propertyChangeSupportSerializedDataVersion>2</propertyChangeSupportSerializedDataVersion>`,
      `            </default>`,
      `            <null/>`,
      `          </java.beans.PropertyChangeSupport>`,
      `        </YYqi7YMkywwjRFe5Kim>`,
      `      </Szzuzda1Wy8znaA6m5P>`,
      `      <FDXD43pkpmKenzTqtw4q>RBD 1</FDXD43pkpmKenzTqtw4q>`,
      `      <ZhtdCmZro6yfqW1YjvaY serialization="custom">`,
      `        <java.beans.PropertyChangeSupport>`,
      `          <default>`,
      `            <source class="org.modcs.tools.rbd.evaluatorrbd.Szzuzda1Wy8znaA6m5P" reference="../../../.."/>`,
      `            <propertyChangeSupportSerializedDataVersion>2</propertyChangeSupportSerializedDataVersion>`,
      `          </default>`,
      `          <null/>`,
      `        </java.beans.PropertyChangeSupport>`,
      `      </ZhtdCmZro6yfqW1YjvaY>`,
      `    </org.modcs.tools.rbd.evaluatorrbd.Szzuzda1Wy8znaA6m5P>`
    ].join("\n");

    return [
      `<com.local.entities.ProjectDesdac>`,
      `  <mO9gdYnZSuJR1LmL3vFI>true</mO9gdYnZSuJR1LmL3vFI>`,
      `  <FDXD43pkpmKenzTqtw4q>${escXml(modelName)}</FDXD43pkpmKenzTqtw4q>`,
      `  <ZhtdCmZro6yfqW1YjvaY>6.2</ZhtdCmZro6yfqW1YjvaY>`,
      `  <FWOWpURpNuQYsTRburJT/>`,
      buildBlankEfmXml(),
      `  <Z0WbnSGepwFh9BHWDA0g/>`,
      `  <TdOCYFwdcKS9F2mYfYmM/>`,
      `  <HhsCZjrf8253pv5WNvC>`,
      `    <fDk4K6eOk0slPfSPzYgs>`,
      `      <HhsCZjrf8253pv5WNvC>`,
      `        <abcde.GMiel4SEoP6xamQUUZVb>`,
      `          <HhsCZjrf8253pv5WNvC>Init</HhsCZjrf8253pv5WNvC>`,
      `          <ZHSH4T1GhNKCPxnUfNK9>`,
      `            <abcde.tdBGd9gwOvzUfMu3kmAQ>`,
      `              <Szzuzda1Wy8znaA6m5P>12</Szzuzda1Wy8znaA6m5P>`,
      `              <HhsCZjrf8253pv5WNvC reference="../../.."/>`,
      `              <ZHSH4T1GhNKCPxnUfNK9 reference="../../.."/>`,
      `              <fDk4K6eOk0slPfSPzYgs>1.0</fDk4K6eOk0slPfSPzYgs>`,
      `            </abcde.tdBGd9gwOvzUfMu3kmAQ>`,
      `          </ZHSH4T1GhNKCPxnUfNK9>`,
      `          <fDk4K6eOk0slPfSPzYgs>`,
      `            <abcde.tdBGd9gwOvzUfMu3kmAQ reference="../../ZHSH4T1GhNKCPxnUfNK9/abcde.tdBGd9gwOvzUfMu3kmAQ"/>`,
      `          </fDk4K6eOk0slPfSPzYgs>`,
      `          <ugfrhTuaOrL7RE6r5FKR>0.0</ugfrhTuaOrL7RE6r5FKR>`,
      `          <s9hP4ty4c8XbALxkbd6>true</s9hP4ty4c8XbALxkbd6>`,
      `        </abcde.GMiel4SEoP6xamQUUZVb>`,
      `      </HhsCZjrf8253pv5WNvC>`,
      `      <ZHSH4T1GhNKCPxnUfNK9/>`,
      `      <fDk4K6eOk0slPfSPzYgs/>`,
      `    </fDk4K6eOk0slPfSPzYgs>`,
      `    <ugfrhTuaOrL7RE6r5FKR>ET 1</ugfrhTuaOrL7RE6r5FKR>`,
      `    <s9hP4ty4c8XbALxkbd6>&lt;mxGraphModel&gt;&lt;root&gt;&lt;mxCell id="0"/&gt;&lt;mxCell id="1" parent="0"&gt;&lt;mxGeometry as="geometry" height="50.0" width="60.0" y="-2.958984375"/&gt;&lt;/mxCell&gt;&lt;mxCell id="2" parent="1" style="shape=rectangle;strokeWidth=2;verticalLabelPosition=bottom;horizontalLabelPosition=center;fillColor=#FFFFFF;strokeColor=#000000;" value="Init" vertex="1"&gt;&lt;mxGeometry as="geometry" height="30.0" width="40.0" x="20.0" y="20.0"/&gt;&lt;/mxCell&gt;&lt;/root&gt;&lt;/mxGraphModel&gt;</s9hP4ty4c8XbALxkbd6>`,
      `  </HhsCZjrf8253pv5WNvC>`,
      `  <ETxMy0IGUpk2glyvuaPz>`,
      `    <abcde.hDGieznhZjSwv9C0Wu2I>`,
      `      <ZhtdCmZro6yfqW1YjvaY>`,
      `        <Szzuzda1Wy8znaA6m5P>0</Szzuzda1Wy8znaA6m5P>`,
      `        <YYqi7YMkywwjRFe5Kim>0</YYqi7YMkywwjRFe5Kim>`,
      `        <mO9gdYnZSuJR1LmL3vFI>0</mO9gdYnZSuJR1LmL3vFI>`,
      `        <FDXD43pkpmKenzTqtw4q>0</FDXD43pkpmKenzTqtw4q>`,
      `        <ZhtdCmZro6yfqW1YjvaY>0</ZhtdCmZro6yfqW1YjvaY>`,
      `        <HhsCZjrf8253pv5WNvC>0</HhsCZjrf8253pv5WNvC>`,
      `        <jbFGuZwO3YVVN4TUFxMv/>`,
      `        <EK59Mhbt1hylyRwuMSBD/>`,
      `        <LCIws3JWF5lWCjhafOk/>`,
      `        <FWOWpURpNuQYsTRburJT/>`,
      `        <KuQjagj4MdTpQIi0Ohsd/>`,
      `        <Z0WbnSGepwFh9BHWDA0g/>`,
      `        <ZHSH4T1GhNKCPxnUfNK9/>`,
      `      </ZhtdCmZro6yfqW1YjvaY>`,
      `      <yWmtn6d2doiKX4QxaSdU>SPN 1</yWmtn6d2doiKX4QxaSdU>`,
      `    </abcde.hDGieznhZjSwv9C0Wu2I>`,
      `  </ETxMy0IGUpk2glyvuaPz>`,
      buildBlankNonSpnShellXml({ rbdTabXml }),
      `</com.local.entities.ProjectDesdac>`
    ].join("\n") + "\n";
  }

  function exportMercuryXml(ast, options = {}) {
    if (!ast) throw new Error("AST ausente para exportação Mercury XML.");
    if (ast.modelType === "RBD") {
      return exportRbdMercuryXml(ast, options);
    }
    return exportSpnMercuryXml(ast, options);
  }

  return {
    importMercuryXml,
    exportMercuryXml,
    isMercuryXmlFilename,
    isZipBytes,
    extractMercuryXmlText,
    parseXmlTree
  };
});
