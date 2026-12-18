window.SvoiMarkdown = (() => {
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function render(text) {
    if (!text) return '';
    let escaped = escapeHtml(text);

    // Extract fenced code blocks first so inner formatting doesn't alter them
    const codeBlocks = [];
    escaped = escaped.replace(/```([\s\S]*?)```/g, (_m, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre><code>${code.replace(/^\n+|\n+$/g, '')}</code></pre>`);
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    const inlineCodes = [];
    escaped = escaped.replace(/`([^`\n]+)`/g, (_m, code) => {
      const idx = inlineCodes.length;
      inlineCodes.push(`<code>${code}</code>`);
      return `\u0000INLINECODE_${idx}\u0000`;
    });

    // Links (only http/https)
    escaped = escaped.replace(
      /(https?:\/\/[^\s<]+)/g,
      (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
    );

    // Bold, italic, strikethrough
    escaped = escaped.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    escaped = escaped.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    escaped = escaped.replace(/~~(.+?)~~/g, '<del>$1</del>');

    // Mentions
    escaped = escaped.replace(/(^|\s)(@[a-zA-Z0-9_.\-а-яА-ЯёЁ]+)/g, '$1<span class="mention">$2</span>');

    // Line breaks
    escaped = escaped.replace(/\n/g, '<br>');

    // Restore code blocks
    escaped = escaped.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_m, i) => inlineCodes[Number(i)]);
    escaped = escaped.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, i) => codeBlocks[Number(i)]);

    return escaped;
  }

  return { escapeHtml, render };
})();
