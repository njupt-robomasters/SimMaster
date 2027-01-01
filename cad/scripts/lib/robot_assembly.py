"""Assembly constraints for re-importing articulated MJCF packages."""
import json
import shutil
from pathlib import Path


def calibrate_contacts(root, settings):
    """Keep tuned joint stops and contact properties on matching MJCF names."""
    fields = {
        'joint': ('range', 'armature', 'damping', 'stiffness', 'springref', 'solreflimit',
                  'solimplimit', 'frictionloss', 'solreffriction'),
        'geom': ('priority', 'condim', 'friction', 'solref', 'solimp', 'margin'),
    }
    for tag, keys in fields.items():
        path = f'worldbody//{tag}'
        references = {e.get('name'): e for e in settings.findall(path) if e.get('name')}
        for item in root.findall(path):
            reference = references.get(item.get('name'))
            if reference is not None:
                for key in keys:
                    if key in reference.attrib:
                        item.set(key, reference.attrib[key])


def chassis_envelopes(profile, read_vertices):
    """Return extra hull vertices in the fixed link's own Z-up metre frame.

    Keep the source collision hull. Extend its shell to the visual geometry
    above the declared lower plane, leaving running gear to its own colliders.
    """
    path = Path(__file__).resolve().parents[2] / 'robots' / profile['profileId'] / 'assembly.json'
    if not path.is_file():
        return {}
    assembly = json.loads(path.read_bytes())
    link = assembly['fixedChassis']
    floor = -profile['standingPose']['baseHeightM']
    bottom = assembly['hullFloorM']
    if not floor < bottom:
        raise ValueError(f'{link} hull floor must be above the standing ground plane')
    shell = []
    for point in read_vertices(link):
        if point[2] < floor:
            raise ValueError(f'{link} crosses the standing ground plane. Attach wheel hardware to its moving link.')
        if point[2] >= bottom:
            shell.append(point)
    if not shell:
        raise ValueError(f'Missing chassis shell for {link}')
    return {f'{link}_col': shell}


def write_collision_mesh(source, target, shell):
    if shell is None:
        shutil.copyfile(source, target)
        return
    import numpy as np
    from trimesh import load_mesh
    from trimesh.convex import convex_hull
    vertices = load_mesh(source, process=False).vertices
    convex_hull(np.vstack((vertices, shell))).export(target)
