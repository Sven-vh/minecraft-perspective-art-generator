# Builds a block palette (per-face average colours) from a Minecraft client jar.
# Only numbers and texture *names* are written out, never texture images.
# Usage: python -I mc_palette.py <out.json>
import io, json, os, sys, zipfile
from PIL import Image
import numpy as np

VERS = os.path.join(os.environ['APPDATA'], '.minecraft', 'versions')
MAIN = '26.1.2'
# Older jars used to find the first version that has each block (label -> jar folder).
HISTORY = [('1.16', '1.16.5'), ('1.19', '1.19.2'), ('1.19.4', '1.19.4'), ('1.20', '1.20.1'), ('1.20.3', '1.20.4'),
           ('1.20.5', '1.20.6'), ('1.21', '1.21'), ('1.21.4', '1.21.8'), ('1.21.11', '1.21.11'), ('26.1', '26.1.2')]

def jar(name):
    return zipfile.ZipFile(os.path.join(VERS, name, name + '.jar'))

z = jar(MAIN)
names = set(z.namelist())

def read_json(path):
    return json.loads(z.read(path))

def strip_ns(s):
    return s.split(':', 1)[1] if ':' in s else s

model_cache = {}
def load_model_chain(model):
    model = strip_ns(model)
    chain = []
    while model:
        p = f'assets/minecraft/models/{model}.json'
        if p not in names:
            break
        m = model_cache.get(p) or read_json(p)
        model_cache[p] = m
        chain.append((model, m))
        model = strip_ns(m['parent']) if 'parent' in m else None
    return chain

def resolve(ref, textures, depth=0):
    while ref.startswith('#') and depth < 20:
        ref = textures.get(ref[1:], ref)
        depth += 1
        if not isinstance(ref, str):
            return None
    return None if ref.startswith('#') else strip_ns(ref)

def default_variant(bs):
    if 'variants' not in bs:
        return None
    v = bs['variants']
    keys = list(v.keys())
    for pref in ('', 'axis=y'):
        if pref in v:
            pick = v[pref]
            break
    else:
        # choose the key that looks like a default (powered=false, lit=false, ...)
        good = [k for k in keys if all(p.split('=')[1] in ('false', 'none', 'north', 'y', '0', 'bottom', 'floor', 'up') or p.split('=')[0] in ('facing',) for p in k.split(',') if '=' in p)]
        pick = v[good[0]] if good else v[keys[0]]
    if isinstance(pick, list):
        pick = pick[0]
    return pick

tex_cache = {}
def tex_stats(tex):
    if tex in tex_cache:
        return tex_cache[tex]
    p = f'assets/minecraft/textures/{tex}.png'
    if p not in names:
        tex_cache[tex] = None
        return None
    img = Image.open(io.BytesIO(z.read(p))).convert('RGBA')
    a = np.asarray(img).astype(np.float64) / 255.0
    w = a.shape[1]
    frames = a.shape[0] // w if a.shape[0] > w else 1
    animated = (p + '.mcmeta') in names
    rgb = a[..., :3]
    alpha = a[..., 3]
    lin = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    opaque_frac = float((alpha > 0.99).mean())
    wts = alpha[..., None]
    mean_lin = (lin * wts).sum(axis=(0, 1)) / max(wts.sum(), 1e-9)
    srgb = np.where(mean_lin <= 0.0031308, mean_lin * 12.92, 1.055 * mean_lin ** (1 / 2.4) - 0.055)
    # texture "busyness": std of luminance, helps the app prefer calm blocks if wanted
    lum = (0.2126 * lin[..., 0] + 0.7152 * lin[..., 1] + 0.0722 * lin[..., 2])
    stats = {
        'rgb': [int(round(c * 255)) for c in np.clip(srgb, 0, 1)],
        'opaque': opaque_frac,
        'animated': animated or frames > 1,
        'noise': round(float(lum.std()), 4),
    }
    tex_cache[tex] = stats
    return stats

FACES = ['up', 'down', 'north', 'south', 'east', 'west']
blocks = {}
skipped = {}
for n in sorted(names):
    if not (n.startswith('assets/minecraft/blockstates/') and n.endswith('.json')):
        continue
    bid = n.rsplit('/', 1)[1][:-5]
    bs = read_json(n)
    var = default_variant(bs)
    if var is None:
        skipped[bid] = 'multipart'
        continue
    chain = load_model_chain(var['model'])
    if not chain:
        skipped[bid] = 'no model'
        continue
    textures = {}
    for _, m in reversed(chain):
        textures.update(m.get('textures', {}))
    elements = next((m['elements'] for _, m in chain if 'elements' in m), None)
    if not elements or len(elements) != 1:
        skipped[bid] = 'not single element'
        continue
    el = elements[0]
    if el.get('from') != [0, 0, 0] or el.get('to') != [16, 16, 16] or set(el.get('faces', {}).keys()) != set(FACES):
        skipped[bid] = 'not full cube'
        continue
    if any('tintindex' in f for f in el['faces'].values()):
        skipped[bid] = 'tinted'
        continue
    if var.get('x') or (var.get('y') and len({resolve(el['faces'][f]['texture'], textures) for f in FACES}) > 1):
        rot = True
    else:
        rot = False
    faces = {f: resolve(el['faces'][f]['texture'], textures) for f in FACES}
    if any(t is None for t in faces.values()):
        skipped[bid] = 'unresolved texture'
        continue
    st = {f: tex_stats(faces[f]) for f in FACES}
    if any(s is None for s in st.values()):
        skipped[bid] = 'missing texture'
        continue
    blocks[bid] = {
        'faces': {f: faces[f].replace('block/', '') for f in FACES},
        'rotated_default': rot,
    }

# first version per block
first = {}
for label, folder in HISTORY:
    try:
        with jar(folder) as hz:
            have = {x.rsplit('/', 1)[1][:-5] for x in hz.namelist() if x.startswith('assets/minecraft/blockstates/') and x.endswith('.json')}
    except FileNotFoundError:
        continue
    for b in blocks:
        if b not in first and b in have:
            first[b] = label
for b in blocks:
    blocks[b]['since'] = first.get(b, '26.1')

textures_out = {k.replace('block/', ''): v for k, v in tex_cache.items() if v is not None}
out = {'source': MAIN, 'blocks': blocks, 'textures': textures_out, 'skipped_count': len(skipped)}
with open(sys.argv[1], 'w') as f:
    json.dump(out, f, indent=1)
print('blocks', len(blocks), 'textures', len(textures_out), 'skipped', len(skipped))
print(' '.join(sorted(blocks)))
