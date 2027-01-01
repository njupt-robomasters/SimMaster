// Validate the shared schema before embedding its original text.
import fs from 'node:fs';

const [, , source, header] = process.argv;
const schema = fs.readFileSync(source, 'utf8').replace(/\r\n?/g, '\n');
JSON.parse(schema);

// Keep literals below MSVC's size limit without splitting Unicode characters.
const characters = Array.from(schema);
const lines = ['#pragma once', 'namespace render {', 'inline constexpr char kRenderSettings[] ='];
for (let i = 0; i < characters.length; i += 2048) {
  lines.push(JSON.stringify(characters.slice(i, i + 2048).join('')));
}
fs.writeFileSync(header, lines.join('\n') + ';\n}\n');
