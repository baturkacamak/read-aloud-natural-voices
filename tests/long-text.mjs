/** A book-sized synthetic article catches quadratic text-map construction. */
export async function checkLongText({ evalIso, check }) {
  const result = await evalIso(`(() => {
    const article = document.createElement('article');
    article.id = 'long-text-regression';
    const sentence = 'Uzun yazının sözcükleri doğru sırayla ve kesintisiz okunabilmelidir. ';
    const expected = ('Başlangıç ' + sentence.repeat(12) + ' son sözcük.').replace(/\\s+/g, ' ').trim();
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < 1000; index++) {
      const paragraph = document.createElement('p');
      paragraph.id = 'long-text-part-' + index;
      paragraph.append('Baş\\u00adlangıç  ', Object.assign(document.createElement('strong'), {textContent: sentence.repeat(12)}), '\\n son\\u200b sözcük.');
      fragment.append(paragraph);
    }
    article.append(fragment);
    document.body.prepend(article);
    try {
      const started = performance.now();
      const blocks = __sesliOkuTest.collect();
      const chunks = __sesliOkuTest.mappedChunks('#long-text-part-0');
      const cases = [expected, 'Sözcük '.repeat(200).trim(), 'x'.repeat(1100), 'Kısa cümle.'];
      const startup = cases.map(text => ({ text, parts: __sesliOkuTest.splitStartup(text) }));
      return { ms: performance.now() - started, count: blocks.length,
        chunks, startup,
        chars: blocks.reduce((sum, block) => sum + block.text.length, 0),
        exact: blocks.every((block, index) => block.id === 'long-text-part-' + index && block.text === expected && block.mapped) };
    } finally { article.remove(); }
  })()`);
  console.log(`\n  Long article extraction: ${Math.round(result.ms)} ms, ${result.chars} characters`);
  check('book-sized article preserves every paragraph, normalized character and DOM mapping', result.count === 1000 && result.chars > 750000 && result.exact, JSON.stringify(result));
  // Generous headroom for CI; the former growing-string loop stalls for tens
  // of seconds on this size, whereas a linear walk completes well below 3 s.
  check('book-sized article preparation avoids a long main-thread stall', result.ms < 3000, Math.round(result.ms) + ' ms');
  check('startup sends a short first chunk and keeps normal-sized following chunks', result.startup.every(({parts}) => parts[0].length <= 180 && parts.every(part => part.length <= 900)) && result.startup[0].parts[1].length > 180);
  check('startup splitting preserves all text including unbroken words', result.startup.every(({text, parts}) => parts.join('').replace(/\s/g, '') === text.replace(/\s/g, '')));
  check('startup chunk ends at the first sentence when possible', result.startup[0].parts[0] === 'Başlangıç Uzun yazının sözcükleri doğru sırayla ve kesintisiz okunabilmelidir.');
  check('startup splitting preserves original DOM text offsets', result.chunks.every(chunk => result.startup[0].text.slice(chunk.offset, chunk.offset + chunk.text.length) === chunk.text));
}
