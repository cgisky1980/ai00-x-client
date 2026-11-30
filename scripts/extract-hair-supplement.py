"""Extract the legacy slotless Albedo_Afro_Big_B sprite (path_id 7887) into a
supplement (albedo crop, color-mask crop, weighted mesh) for the pack builder."""
import json
import os
import struct

import UnityPy
from PIL import Image

GAME = r'C:/baidunetdiskdownload/XD10425/Little Sim World'
DATA = os.path.join(GAME, 'Little Sim World_Data/data.unity3d')
ALBEDO_ATLAS = os.path.join(GAME, 'tools/assetripper/export/ExportedProject/Assets/Texture2D/Albedo_Hair_Afro_Big.png')
CMT_ATLAS = os.path.join(GAME, 'tools/assetripper/export/ExportedProject/Assets/Texture2D/CMT_Hair_Afro_Big.png')
OUT = os.path.join('packages', 'aa-avatar-packs', 'supplements', 'hair-afro-big-b')

VERTEX_FORMAT = {
    0: ('f', 4), 1: ('f', 2), 2: ('f', 3), 3: ('f', 4),
    4: ('f', 4), 5: ('f', 4), 6: ('f', 4), 7: ('f', 4),
    8: ('f', 4), 9: ('f', 4), 10: ('f', 4), 11: ('f', 4),
    12: ('f', 4), 13: ('f', 4), 14: ('f', 4),
}


def channel(data, channels, strides, stream_off, idx, n, default):
    c = channels[idx] if idx < len(channels) else None
    if not c or not (c['dimension'] & 0xF):
        return [default] * n
    fmt, _ = VERTEX_FORMAT.get(c['format'], ('f', 4))
    dim = c['dimension'] & 0xF
    so = stream_off[c['stream']]
    st = strides[c['stream']]
    co = c['offset']
    return [struct.unpack_from('<' + fmt * dim, data, so + i * st + co) for i in range(n)]


def mesh_of(sprite_typetree):
    rd = sprite_typetree['m_RD']
    vd = rd['m_VertexData']
    n = vd['m_VertexCount']
    channels = vd['m_Channels']
    data = bytes(vd['m_DataSize'])
    stream_count = max((c['stream'] for c in channels), default=0) + 1
    strides = {}
    for c in channels:
        dim = c['dimension'] & 0xF
        if dim:
            strides[c['stream']] = strides.get(c['stream'], 0) + dim * VERTEX_FORMAT.get(c['format'], ('f', 4))[1]
    stream_off = {}
    offset = 0
    for s in range(stream_count):
        stream_off[s] = offset
        offset = (offset + n * strides.get(s, 0) + 15) & ~15

    pos = channel(data, channels, strides, stream_off, 0, n, (0, 0, 0))
    uv0 = channel(data, channels, strides, stream_off, 4, n, (0, 0))
    weights = channel(data, channels, strides, stream_off, 12, n, (1, 0, 0, 0))
    indices = channel(data, channels, strides, stream_off, 13, n, (0, 0, 0, 0))

    rect = sprite_typetree['m_Rect']
    piv = sprite_typetree['m_Pivot']
    ppu = sprite_typetree.get('m_PixelsToUnits', 512) or 512
    tro = rd.get('textureRectOffset') or {}
    tr = rd.get('textureRect') or {}
    tx, ty0 = tro.get('x', 0), tro.get('y', 0)
    tw, th = tr.get('width', 1), tr.get('height', 1)
    tight_top = rect['height'] - ty0 - th

    verts = []
    for i in range(n):
        x, y, z = pos[i][:3]
        X = piv['x'] * rect['width'] + x * ppu
        Y = (1 - piv['y']) * rect['height'] - y * ppu
        u = (X - tx) / tw if tw else 0
        vv = (Y - tight_top) / th if th else 0
        verts.append([round(x, 5), round(y, 5), round(u, 5), round(vv, 5),
                      *[round(float(a), 5) for a in weights[i][:4]],
                      *[int(a) for a in indices[i][:4]]])
    ib = bytes(rd.get('m_IndexBuffer') or [])
    count = min((rd.get('m_SubMeshes') or [{}])[0].get('indexCount', len(ib) // 2), len(ib) // 2)
    tris = list(struct.unpack_from('<' + 'H' * count, ib, 0)) if count else []
    return verts, tris, rect, piv, ppu, tro, tr


env = UnityPy.load(DATA)
sprite = None
for obj in env.objects:
    if obj.type.name == 'Sprite' and obj.path_id == 7887:
        sprite = obj
        break
if sprite is None:
    raise SystemExit('sprite 7887 not found')
t = sprite.read_typetree()
print('name', t.get('m_Name'))
verts, tris, rect, piv, ppu, tro, tr = mesh_of(t)
print('verts', len(verts), 'tris', len(tris), 'indexCount', len(tris))
print('rect', rect, 'pivot', piv, 'ppu', ppu)
print('textureRect', tr, 'offset', tro)

# Unity Y is bottom-up; PNG (top-down) y = atlasHeight - rect.y - rect.height.
with Image.open(ALBEDO_ATLAS) as atlas:
    aw, ah = atlas.size
    left = round(rect['x'])
    top = round(ah - rect['y'] - rect['height'])
    width = round(rect['width'])
    height = round(rect['height'])
    print('albedo atlas', aw, ah, 'crop', (left, top, width, height))
    atlas.crop((left, top, left + width, top + height)).save(os.path.join(OUT, 'albedo.png'))
with Image.open(CMT_ATLAS) as cmt:
    cw, ch = cmt.size
    print('cmt atlas', cw, ch)
    cmt.crop((left, top, left + width, top + height)).save(os.path.join(OUT, 'mask.png'))

payload = {
    'slot': 'Hair',
    'style': 'Afro_Big',
    'direction': 'B',
    'source': 'Albedo_Afro_Big_B',
    'pathId': 7887,
    'entry': {
        'width': tr['width'], 'height': tr['height'],
        'frameWidth': rect['width'], 'frameHeight': rect['height'],
        'pivotX': piv['x'], 'pivotY': piv['y'],
    },
    'mesh': {'verts': verts, 'tris': tris},
}
with open(os.path.join(OUT, 'sprite.json'), 'w', encoding='utf8') as handle:
    json.dump(payload, handle, ensure_ascii=False, indent=1)
print('written', OUT)
