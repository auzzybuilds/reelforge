// Scene fixture used by CLI and worker tests. The import is type-only, so this file needs no build step.
import type { Video } from '../../src/index.js';

const video: Video = {
  meta: { name: 'fixture', width: 320, height: 180, fps: 30 },
  background: '#070b16',
  scenes: [
    {
      id: 'only',
      duration: 0.2,
      background: '#12204a',
      layers: [
        { type: 'shape', shape: 'circle', x: 90, y: 90, width: 80, height: 80, fill: '#ffd166' },
        { type: 'text', text: 'fixture', x: 190, y: 90, fontSize: 36, fontWeight: 800, color: '#ffffff' },
      ],
    },
  ],
};

export default video;
