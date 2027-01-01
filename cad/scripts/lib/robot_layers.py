"""Select the files that accompany a regenerated robot body."""
import json
from pathlib import Path
import re
import shutil


def asset_path(directory: Path, name: str) -> Path:
    if not name or '\\' in name or ':' in name or any(part in ('', '.', '..') for part in name.split('/')):
        raise ValueError(f'Invalid package path: {name}')
    file = directory / name
    if not file.resolve().is_relative_to(directory.resolve()):
        raise ValueError(f'Path escapes package: {file}')
    return file


def _local_files(template: Path) -> list[str]:
    ecu = 'local/ecu.json'
    config = json.loads(asset_path(template, ecu).read_bytes())
    if config.get('schemaVersion') != 2 or not 1 <= len(config.get('boards', [])) <= 32:
        raise ValueError(f'Expected local/ecu.json v2 with 1..32 boards in {template}')
    files = {ecu}
    for board in config['boards']:
        path = board.get('firmwarePath', '')
        if (not re.fullmatch(r'local/firmware/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,123}\.elf', path)
                or re.match(r'(?:con|nul|prn|aux|com\d|lpt\d)\.', Path(path).name, re.IGNORECASE)):
            raise ValueError(f'Invalid board firmware path: {path}')
        files.add(path)
    # Optional libraries and sensor settings are data. Do not export source trees,
    # build intermediates, unlisted firmware or any other loose private files.
    for name in ('local/motors.json', 'local/supercaps.json'):
        if asset_path(template, name).is_file():
            files.add(name)
    index = template.parent.parent / 'manifest.json'
    if index.is_file():
        prefix = f'robots/{template.name}/'
        manifest = json.loads(index.read_bytes())
        for entry in manifest['files']:
            path = entry['path']
            if path.startswith(prefix + 'local/') and not path.startswith(prefix + 'local/firmware/'):
                if manifest['bundles'][entry['bundleId']]['kind'] != 'robot-local':
                    raise ValueError(f'Incorrect local bundle: {path}')
                if path.lower().endswith('.elf'):
                    raise ValueError(f'Unexpected firmware location: {path}')
                files.add(path.removeprefix(prefix))
    return sorted(files)


def export_plan(template: Path, target: Path, include_local: bool) -> list[tuple[Path, Path]]:
    """An in-place CAD rebuild never removes or rewrites existing electronics."""
    if template.resolve() == target.resolve():
        return []
    if any((target / name).exists() for name in ('ecu.json', 'firmware', 'local')):
        raise ValueError(f'Choose a clean robot output directory without local electronics: {target}')
    names = ['robot.json']
    if include_local:
        names.extend(_local_files(template))
    plan = []
    for name in names:
        source, destination = asset_path(template, name), asset_path(target, name)
        if not source.is_file():
            raise FileNotFoundError(source)
        if source != source.resolve() or destination != destination.resolve():
            raise ValueError(f'Robot export path is a link: {name}')
        plan.append((source, destination))
    return plan


def export_files(plan: list[tuple[Path, Path]]) -> None:
    for source, destination in plan:
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
