import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { expect, test } from '@playwright/test';

// Loads the published core entry straight from packages/core/src (erasable TypeScript) so the
// renderer API is exercised directly, without the editor UI.
const CORE_SOURCE = new URL('../../packages/core/src/', import.meta.url);
const REGL_SOURCE = new URL('../../node_modules/regl/dist/regl.js', import.meta.url);

const HARNESS = `<!doctype html><meta charset="utf-8">
<script type="importmap">{"imports":{"regl":"/__core/regl.js"}}</script>
<script type="module">
  import * as core from '/__core/index.ts';
  window.__core = core;
  window.__coreReady = true;
</script>`;

async function openHarness(page) {
  await page.route('**/__core/**', (route) => {
    const name = new URL(route.request().url()).pathname.replace('/__core/', '');
    if (name === 'harness.html') return route.fulfill({ contentType: 'text/html', body: HARNESS });
    if (name === 'regl.js') {
      const body = `const module = { exports: {} }; const exports = module.exports;\n${readFileSync(REGL_SOURCE, 'utf8')}\nexport default module.exports;`;
      return route.fulfill({ contentType: 'text/javascript', body });
    }
    const source = readFileSync(new URL(name, CORE_SOURCE), 'utf8');
    return route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(source) });
  });
  await page.goto('/__core/harness.html');
  await page.waitForFunction(() => window.__coreReady === true);
}

test.describe('core in-place source canvas update', () => {
  for (const blockPercent of [3.5, 30]) {
    test(`matches a fresh setSource byte-for-byte without reallocating (blockPercent ${blockPercent})`, async ({ page }) => {
      await openHarness(page);
      const result = await page.evaluate(async (percent) => {
        const { createGpuFilter } = window.__core;
        const width = 64;
        const height = 40;
        const exportScale = 300;
        const params = { blockPercent: percent };
        const pattern = (seed) => {
          const pixels = new Uint8Array(width * height * 4);
          for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
              const i = (y * width + x) * 4;
              pixels[i] = (x * 7 + seed * 31) % 256;
              pixels[i + 1] = (y * 11 + seed * 17) % 256;
              pixels[i + 2] = ((x ^ y) * 5 + seed * 13) % 256;
              pixels[i + 3] = 255;
            }
          }
          return pixels;
        };
        const exportSize = { width: width * 3, height: height * 3, params };

        // The preview canvas does not preserve its drawing buffer, so copy it in the same task.
        const readPreview = (canvas) => {
          const copy = document.createElement('canvas');
          copy.width = canvas.width;
          copy.height = canvas.height;
          const context = copy.getContext('2d');
          context.drawImage(canvas, 0, 0);
          return context.getImageData(0, 0, copy.width, copy.height).data;
        };
        const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
        const toCanvas = (pixels) => {
          const source = document.createElement('canvas');
          source.width = width;
          source.height = height;
          source.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
          return source;
        };
        const frames = [2, 3, 4].map((seed) => toCanvas(pattern(seed)));

        const canvas = document.createElement('canvas');
        const renderer = createGpuFilter({ canvas });
        renderer.setSource({ width, height, pixels: pattern(1), params, exportScale });
        await renderer.requestPreview(params, { immediate: true });

        const counts = { createFramebuffer: 0, checkFramebufferStatus: 0, createTexture: 0, canvasWidth: 0 };
        const restore = [];
        for (const name of ['createFramebuffer', 'checkFramebufferStatus', 'createTexture']) {
          const original = WebGL2RenderingContext.prototype[name];
          WebGL2RenderingContext.prototype[name] = function (...args) {
            counts[name] += 1;
            return original.apply(this, args);
          };
          restore.push(() => { WebGL2RenderingContext.prototype[name] = original; });
        }
        const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
        Object.defineProperty(HTMLCanvasElement.prototype, 'width', {
          ...widthDescriptor,
          set(value) { if (this === canvas) counts.canvasWidth += 1; widthDescriptor.set.call(this, value); },
        });
        restore.push(() => Object.defineProperty(HTMLCanvasElement.prototype, 'width', widthDescriptor));

        let size;
        let updatedPreview;
        for (const frame of frames) {
          size = renderer.updateSourceCanvas(frame);
          const rendered = renderer.requestPreview(params, { immediate: true });
          updatedPreview = readPreview(canvas);
          await rendered;
        }
        for (const undo of restore) undo();

        let mismatch = null;
        try {
          renderer.updateSourceCanvas(document.createElement('canvas'));
        } catch (cause) {
          mismatch = cause.name;
        }

        const referenceCanvas = document.createElement('canvas');
        const reference = createGpuFilter({ canvas: referenceCanvas });
        reference.setSource({ width, height, pixels: pattern(4), params, exportScale });
        const referenceRendered = reference.requestPreview(params, { immediate: true });
        const expectedPreview = readPreview(referenceCanvas);
        await referenceRendered;

        const updatedExport = await renderer.exportRgba(exportSize);
        const expectedExport = await reference.exportRgba(exportSize);
        renderer.destroy();
        reference.destroy();
        return {
          counts,
          size,
          mismatch,
          previewIdentical: same(updatedPreview, expectedPreview),
          exportIdentical: same(updatedExport.pixels, expectedExport.pixels),
        };
      }, blockPercent);

      expect(result.counts).toEqual({ createFramebuffer: 0, checkFramebufferStatus: 0, createTexture: 0, canvasWidth: 0 });
      expect(result.size).toEqual({ width: 192, height: 120 });
      expect(result.mismatch).toBe('TypeError');
      expect(result.previewIdentical, 'in-place update must preview exactly like a fresh setSource').toBe(true);
      expect(result.exportIdentical, 'in-place update must export exactly like a fresh setSource').toBe(true);
    });
  }

  test('uploads a WebGL source canvas in the same orientation as flipped readPixels', async ({ page }) => {
    await openHarness(page);
    const result = await page.evaluate(async () => {
      const { createGpuFilter } = window.__core;
      const width = 48;
      const height = 30;
      const params = { blockPercent: 10 };
      // Animated callers draw into a WebGL1 canvas that preserves its drawing buffer.
      const source = document.createElement('canvas');
      source.width = width;
      source.height = height;
      const gl = source.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
      const draw = (seed) => {
        gl.enable(gl.SCISSOR_TEST);
        for (let band = 0; band < 6; band += 1) {
          gl.scissor(0, band * 5, width - band * 6, 5);
          gl.clearColor(((band * 40 + seed) % 256) / 255, ((band * 17 + seed * 3) % 256) / 255, ((255 - band * 30) % 256) / 255, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
      };
      const readTopLeft = () => {
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const row = width * 4;
        const flipped = new Uint8Array(pixels.length);
        for (let y = 0; y < height; y += 1) flipped.set(pixels.subarray((height - 1 - y) * row, (height - y) * row), y * row);
        return flipped;
      };
      draw(1);
      const renderer = createGpuFilter({ canvas: document.createElement('canvas') });
      renderer.setSource({ width, height, pixels: readTopLeft(), params });
      draw(90);
      renderer.updateSourceCanvas(source);
      const updated = await renderer.exportRgba({ width, height, params });

      const reference = createGpuFilter({ canvas: document.createElement('canvas') });
      reference.setSource({ width, height, pixels: readTopLeft(), params });
      const expected = await reference.exportRgba({ width, height, params });
      renderer.destroy();
      reference.destroy();
      return updated.pixels.length === expected.pixels.length && updated.pixels.every((value, i) => value === expected.pixels[i]);
    });
    expect(result, 'canvas upload must match the flipped readPixels source').toBe(true);
  });

  test('rebuilds from the setSource pixels after WebGL context loss and accepts later canvas updates', async ({ page }) => {
    await openHarness(page);
    const result = await page.evaluate(async () => {
      const { createGpuFilter } = window.__core;
      const width = 16;
      const height = 12;
      const fill = (value) => new Uint8Array(width * height * 4).map((_, i) => (i % 4 === 3 ? 255 : (value + i) % 256));
      const toCanvas = (pixels) => {
        const source = document.createElement('canvas');
        source.width = width;
        source.height = height;
        source.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
        return source;
      };
      const exportOf = async (pixels) => {
        const reference = createGpuFilter({ canvas: document.createElement('canvas') });
        reference.setSource({ width, height, pixels });
        const output = await reference.exportRgba({ width, height });
        reference.destroy();
        return output.pixels;
      };
      const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
      const canvas = document.createElement('canvas');
      let restored;
      const restoredOnce = new Promise((resolve) => { restored = resolve; });
      const renderer = createGpuFilter({ canvas, onContextRestored: (error) => restored(error ?? null) });
      const extension = canvas.getContext('webgl2').getExtension('WEBGL_lose_context');
      if (!extension) return { skipped: true };
      renderer.setSource({ width, height, pixels: fill(10) });
      renderer.updateSourceCanvas(toCanvas(fill(90)));
      extension.loseContext();
      await new Promise((resolve) => setTimeout(resolve, 0));
      extension.restoreContext();
      const restoreError = await restoredOnce;
      const afterRestore = (await renderer.exportRgba({ width, height })).pixels;
      renderer.updateSourceCanvas(toCanvas(fill(90)));
      const afterUpdate = (await renderer.exportRgba({ width, height })).pixels;
      renderer.destroy();
      return {
        skipped: false,
        restoreError,
        restoredFromSetSource: same(afterRestore, await exportOf(fill(10))),
        updatedAfterRestore: same(afterUpdate, await exportOf(fill(90))),
      };
    });
    test.skip(result.skipped, 'WEBGL_lose_context is unavailable in this browser project.');
    expect(result.restoreError).toBeNull();
    expect(result.restoredFromSetSource).toBe(true);
    expect(result.updatedAfterRestore).toBe(true);
  });
});
