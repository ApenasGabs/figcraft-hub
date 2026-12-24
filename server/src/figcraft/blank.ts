import { strToU8, zipSync } from 'fflate';

export function buildBlankFigcraftArchive(name: string): Uint8Array {
  const doc = {
    format: 'figcraft',
    version: 1,
    imageIndex: [],
    name: name.trim() || 'Untitled',
    pages: [1],
    nodes: {
      '1': {
        id: 1,
        name: 'Page 1',
        type: 'page',
        background: { r: 0.11764706, g: 0.11764706, b: 0.11764706, a: 1.0 },
        flows: [],
        prototype: {
          device: 'None',
          background: { r: 0.11764706, g: 0.11764706, b: 0.11764706, a: 1.0 },
          rotation: 'portrait',
        },
        guides: [],
        children: [],
        width: 0.0,
        height: 0.0,
      },
    },
    next_id: 2,
    styles: [],
    variables: { collections: [], variables: [] },
    current_page: 1,
    document_colors: [],
    comments: [],
  };

  return zipSync({
    'document.json': strToU8(JSON.stringify(doc)),
  });
}
