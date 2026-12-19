/**
 * A small hand-written scene. Render it with:
 *   reelforge render examples/hello.ts -o out/hello.mp4
 * or preview it frame by frame with:
 *   reelforge preview examples/hello.ts
 */
import type { Video } from 'reelforge';

const video: Video = {
  meta: { name: 'hello', width: 1280, height: 720, fps: 30 },
  background: '#070b16',
  scenes: [
    {
      id: 'hello',
      duration: 2.4,
      background: {
        type: 'linear',
        angle: 150,
        stops: [
          { color: '#12204a', at: 0 },
          { color: '#070b16', at: 1 },
        ],
      },
      layers: [
        {
          type: 'shape',
          shape: 'ring',
          x: 640,
          y: 330,
          width: 460,
          height: 460,
          ringWidth: 3,
          fill: '#5b8cff',
          opacity: 0.7,
          scale: [
            { at: 0, value: 0.9, ease: 'easeInOutSine' },
            { at: 2.4, value: 1.08 },
          ],
        },
        {
          type: 'text',
          text: 'Hello, Reelforge',
          x: 640,
          y: 330,
          fontSize: 96,
          fontWeight: 800,
          color: '#ffffff',
          enter: { type: 'zoomIn', duration: 0.6, ease: 'easeOutCubic' },
        },
        {
          type: 'text',
          text: 'Edit this file, then render it again.',
          x: 640,
          y: 470,
          fontSize: 28,
          fontWeight: 500,
          letterSpacing: 1,
          color: '#a9b6d6',
          enter: { type: 'slideUp', duration: 0.7, delay: 0.45, ease: 'easeOutCubic', distance: 30 },
        },
      ],
    },
  ],
};

export default video;
