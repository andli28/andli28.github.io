// Just enough Markdown for a tutor's messages: paragraphs, lists, code,
// emphasis, and maths handed to KaTeX. Everything is escaped first, so
// nothing the model writes becomes markup.

const esc = s =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * @param {string} src
 * @param {(tex: string, display: boolean) => string} [math] renders maths to
 *   HTML; without it maths is shown as code.
 */
export function renderMarkdown(src, math) {
  const kept = [];
  const keep = html => `\u0000${kept.push(html) - 1}\u0000`;
  const tex = (body, display) =>
    math ? math(body.trim(), display) : `<code>${esc(body.trim())}</code>`;

  let text = String(src).replace(/\r\n?/g, "\n");
  // Take out what must not be touched by the inline rules.
  text = text.replace(/```([\w+-]*)\n([\s\S]*?)(?:\n```|$)/g, (_, lang, code) =>
    keep(
      `<pre><code${lang ? ` data-lang="${esc(lang)}"` : ""}>${esc(code)}</code></pre>`
    )
  );
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, body) =>
    keep(`<div class="st-math">${tex(body, true)}</div>`)
  );
  text = text.replace(/`([^`\n]+)`/g, (_, code) =>
    keep(`<code>${esc(code)}</code>`)
  );
  // A $ that opens maths has no space after it, and one that closes has
  // none before it, which keeps "$5 and $10" as money.
  text = text.replace(
    /(^|[^\\$\w])\$(?!\s)([^$\n]+?)(?<!\s)\$(?![\w$])/g,
    (_, pre, body) => pre + keep(tex(body, false))
  );

  const inline = s =>
    esc(s)
      .replace(/\\\$/g, "$")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
      .replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");

  const out = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n").filter(l => l.trim());
    if (!lines.length) continue;
    let i = 0;
    while (i < lines.length) {
      const bullet = /^\s*[-*]\s+/;
      const number = /^\s*\d+[.)]\s+/;
      const kind = bullet.test(lines[i])
        ? bullet
        : number.test(lines[i])
          ? number
          : null;
      if (kind) {
        const items = [];
        while (i < lines.length && kind.test(lines[i]))
          items.push(`<li>${inline(lines[i++].replace(kind, ""))}</li>`);
        const tag = kind === bullet ? "ul" : "ol";
        out.push(`<${tag}>${items.join("")}</${tag}>`);
        continue;
      }
      const heading = lines[i].match(/^#{1,4}\s+(.*)$/);
      if (heading) {
        out.push(`<h4>${inline(heading[1])}</h4>`);
        i++;
        continue;
      }
      if (/^\s*>\s?/.test(lines[i])) {
        const quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i]))
          quote.push(inline(lines[i++].replace(/^\s*>\s?/, "")));
        out.push(`<blockquote>${quote.join("<br>")}</blockquote>`);
        continue;
      }
      const para = [];
      while (
        i < lines.length &&
        !bullet.test(lines[i]) &&
        !number.test(lines[i]) &&
        !/^#{1,4}\s/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i])
      )
        para.push(lines[i++]);
      const only =
        para.length === 1 && para[0].trim().match(/^\u0000(\d+)\u0000$/);
      // A code block or display maths on its own doesn't need a <p>.
      if (only && /^<(pre|div)/.test(kept[only[1]])) out.push(para[0].trim());
      else out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    }
  }
  return out.join("").replace(/\u0000(\d+)\u0000/g, (_, n) => kept[n]);
}
