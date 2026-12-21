"""Convierte los pesos de Real-ESRGAN (SRVGGNetCompact, pequeños y rápidos en CPU) a ONNX.
Uso: python3 tools/convert_models.py general.pth 32 models/general-x4.onnx   (num_conv: 32 general / 16 anime)"""
import sys, torch, torch.nn as nn, torch.nn.functional as F

class SRVGGNetCompact(nn.Module):
    def __init__(self, num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=16, upscale=4):
        super().__init__()
        self.upscale = upscale
        body = [nn.Conv2d(num_in_ch, num_feat, 3, 1, 1), nn.PReLU(num_parameters=num_feat)]
        for _ in range(num_conv):
            body += [nn.Conv2d(num_feat, num_feat, 3, 1, 1), nn.PReLU(num_parameters=num_feat)]
        body.append(nn.Conv2d(num_feat, num_out_ch * upscale * upscale, 3, 1, 1))
        self.body = nn.ModuleList(body)
        self.up = nn.PixelShuffle(upscale)
    def forward(self, x):
        out = x
        for layer in self.body:
            out = layer(out)
        out = self.up(out)
        return out + F.interpolate(x, scale_factor=self.upscale, mode='nearest')

pth, num_conv, dst = sys.argv[1], int(sys.argv[2]), sys.argv[3]
net = SRVGGNetCompact(num_conv=num_conv)
sd = torch.load(pth, map_location='cpu')
net.load_state_dict(sd['params'] if 'params' in sd else sd, strict=True)
net.eval()
dummy = torch.rand(1, 3, 64, 64)
torch.onnx.export(net, dummy, dst, input_names=['input'], output_names=['output'],
                  dynamic_axes={'input': {2: 'h', 3: 'w'}, 'output': {2: 'H', 3: 'W'}}, opset_version=17, dynamo=False)
print('ok', dst)
