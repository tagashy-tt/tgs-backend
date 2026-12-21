"""Reescala una imagen con Real-ESRGAN compacto (ONNX, CPU) por mosaicos.
Uso: python3 upscale.py entrada salida modelo.onnx --scale 2|4 [--tile 160] [--threads N] [--fmt png|jpg|webp]"""
import argparse, sys
import numpy as np
import onnxruntime as ort
from PIL import Image

ap = argparse.ArgumentParser()
ap.add_argument('src'); ap.add_argument('dst'); ap.add_argument('model')
ap.add_argument('--scale', type=int, default=4); ap.add_argument('--tile', type=int, default=160)
ap.add_argument('--threads', type=int, default=2); ap.add_argument('--fmt', default='png'); ap.add_argument('--max-mp', type=float, default=2.0)
a = ap.parse_args()

so = ort.SessionOptions(); so.intra_op_num_threads = max(1, a.threads); so.inter_op_num_threads = 1
sess = ort.InferenceSession(a.model, so, providers=['CPUExecutionProvider'])
Image.MAX_IMAGE_PIXELS = 40_000_000
try:
    img = Image.open(a.src); img.load()
except Exception:
    print('not an image', file=sys.stderr); sys.exit(2)
if img.size[0] * img.size[1] > a.max_mp * 1_000_000:
    print(f'too large {img.size[0]}x{img.size[1]}', file=sys.stderr); sys.exit(3)
alpha = img.getchannel('A') if img.mode in ('RGBA', 'LA') or 'transparency' in img.info else None
rgb = img.convert('RGB')
w, h = rgb.size
x = np.asarray(rgb, dtype=np.float32).transpose(2, 0, 1)[None] / 255.0
S, T, PAD = 4, a.tile, 10
out = np.zeros((1, 3, h * S, w * S), dtype=np.float32)
for y0 in range(0, h, T):
    for x0 in range(0, w, T):
        y1, x1 = min(y0 + T, h), min(x0 + T, w)
        ya, xa, yb, xb = max(y0 - PAD, 0), max(x0 - PAD, 0), min(y1 + PAD, h), min(x1 + PAD, w)
        o = sess.run(None, {'input': np.ascontiguousarray(x[:, :, ya:yb, xa:xb])})[0]
        out[:, :, y0 * S:y1 * S, x0 * S:x1 * S] = o[:, :, (y0 - ya) * S:(y0 - ya) * S + (y1 - y0) * S, (x0 - xa) * S:(x0 - xa) * S + (x1 - x0) * S]
res = Image.fromarray((np.clip(out[0], 0, 1).transpose(1, 2, 0) * 255.0 + 0.5).astype(np.uint8))
if a.scale != 4:
    res = res.resize((w * a.scale, h * a.scale), Image.LANCZOS)
if alpha is not None:
    res.putalpha(alpha.resize(res.size, Image.LANCZOS))
fmt = a.fmt.lower()
if fmt in ('jpg', 'jpeg'): res.convert('RGB').save(a.dst, 'JPEG', quality=95, subsampling=0)
elif fmt == 'webp': res.save(a.dst, 'WEBP', quality=95, method=4)
else: res.save(a.dst, 'PNG', compress_level=3)
print(f'{w}x{h} -> {res.size[0]}x{res.size[1]}')
