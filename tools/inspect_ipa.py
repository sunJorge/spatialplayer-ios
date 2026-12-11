#!/usr/bin/env python3
"""
Inspect and verify an unsigned iOS `.ipa` archive (`Payload/App.app/Info.plist`, Mach-O arm64 header,
embedded Capacitor/Cordova frameworks, bundled Spatial v2 web assets, optional SHA-256 verification
against local `www/`, and optional `@capgo/capacitor-updater` plugin check) for WO-12 / WO-09G.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import plistlib
import re
import struct
import sys
import zipfile
from pathlib import Path

MH_MAGIC_64 = 0xFEEDFACF
CPU_TYPE_ARM64 = 0x0100000C
VERSIONED_IPA_NAME_RE = re.compile(r"^SpatialPlayer-v(\d+\.\d+\.\d+)-b(\d+)-unsigned\.ipa$")
PUBLIC_PREFIX = "Payload/App.app/public/"
CLIENT_PREFIX = "Payload/App.app/public/client/"
OTA_BUILTIN_HASHES_REL = "ota-builtin-hashes.json"
REQUIRED_4DGS_CLIENT_ASSETS = [
    "Payload/App.app/public/client/index.html",
    "Payload/App.app/public/client/src/player/fourDgsApp.js",
    "Payload/App.app/public/client/src/net/remoteServer.js",
    "Payload/App.app/public/client/device-tiers.json",
]
REQUIRED_LANDSCAPE_ORIENTATIONS = [
    "UIInterfaceOrientationLandscapeRight",
    "UIInterfaceOrientationLandscapeLeft",
]


def _has_device_capability(caps: object, capability: str) -> bool:
    if isinstance(caps, list):
        return capability in caps
    if isinstance(caps, dict):
        return bool(caps.get(capability))
    return False


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def inspect_ipa(
    ipa_path: Path | str,
    verify_www_dir: Path | str | None = None,
    require_updater_plugin: bool = False,
    require_arkit: bool = False,
    require_4dgs_client: bool = False,
    require_versioned_name: bool = True,
) -> dict:
    ipa_path = Path(ipa_path)
    if not ipa_path.is_file():
        raise FileNotFoundError(f"IPA file does not exist: {ipa_path}")

    size_bytes = ipa_path.stat().st_size
    www_hash_check = None
    updater_plugin_check = None
    extra_errors: list[str] = []

    with zipfile.ZipFile(ipa_path, "r") as zf:
        names = zf.namelist()
        name_set = set(names)

        info_plist_entry = "Payload/App.app/Info.plist"
        exec_entry = "Payload/App.app/App"
        cap_cfg_entry = "Payload/App.app/capacitor.config.json"
        if info_plist_entry not in name_set:
            raise AssertionError(f"Missing {info_plist_entry} in IPA")
        if exec_entry not in name_set:
            raise AssertionError(f"Missing {exec_entry} in IPA")

        plist_bytes = zf.read(info_plist_entry)
        plist_data = plistlib.loads(plist_bytes)

        exec_bytes = zf.read(exec_entry)
        exec_header = exec_bytes[:32]
        if len(exec_header) < 8:
            raise AssertionError("Executable Payload/App.app/App is truncated")
        magic, cputype = struct.unpack("<II", exec_header[:8])

        has_code_signature = any(n.startswith("Payload/App.app/_CodeSignature/") for n in names)
        frameworks = sorted(
            {
                n.split("/")[3]
                for n in names
                if n.startswith("Payload/App.app/Frameworks/") and len(n.split("/")) > 3 and n.split("/")[3]
            }
        )
        required_web_assets = [
            "Payload/App.app/public/index.html",
            "Payload/App.app/public/spatial-v2.html",
            "Payload/App.app/public/spatial/v2/app.js",
            "Payload/App.app/public/spatial/v2/headpose.js",
            "Payload/App.app/public/spatial/v2/layerMeshRenderer.js",
            cap_cfg_entry,
        ]
        missing_web_assets = [p for p in required_web_assets if p not in name_set]
        missing_client_assets = [p for p in REQUIRED_4DGS_CLIENT_ASSETS if p not in name_set]
        client_file_count = sum(
            1
            for n in names
            if n.startswith(CLIENT_PREFIX) and not n.endswith("/") and len(n) > len(CLIENT_PREFIX)
        )
        client_web_assets_check = {
            "ok": len(missing_client_assets) == 0,
            "missingClientAssets": missing_client_assets,
            "clientFileCount": client_file_count,
        }
        if require_4dgs_client and missing_client_assets:
            extra_errors.append(
                f"Missing required 4DGS client web assets in IPA: {missing_client_assets}"
            )

        if verify_www_dir is not None:
            www_root = Path(verify_www_dir)
            has_ota_hashes = f"{PUBLIC_PREFIX}{OTA_BUILTIN_HASHES_REL}" in name_set
            if not www_root.is_dir():
                extra_errors.append(f"verify_www_dir does not exist or is not a directory: {www_root}")
                www_hash_check = {
                    "ok": False,
                    "wwwDir": str(www_root),
                    "verifiedFileCount": 0,
                    "mismatchedFiles": [],
                    "missingInIpa": [],
                    "extraInIpa": [],
                    "hasOtaBuiltinHashes": has_ota_hashes,
                }
            else:
                local_files = sorted(
                    p for p in www_root.rglob("*") if p.is_file() and not p.is_symlink()
                )
                local_rel_set: set[str] = set()
                verified_count = 0
                mismatched_files: list[dict] = []
                missing_in_ipa: list[str] = []

                for fpath in local_files:
                    rel_posix = fpath.relative_to(www_root).as_posix()
                    local_rel_set.add(rel_posix)
                    ipa_entry = f"{PUBLIC_PREFIX}{rel_posix}"
                    if ipa_entry not in name_set:
                        missing_in_ipa.append(rel_posix)
                        continue
                    expected_sha = _sha256_file(fpath)
                    actual_sha = _sha256_bytes(zf.read(ipa_entry))
                    if actual_sha != expected_sha:
                        mismatched_files.append(
                            {
                                "path": rel_posix,
                                "expectedSha256": expected_sha,
                                "ipaSha256": actual_sha,
                            }
                        )
                    else:
                        verified_count += 1

                ipa_public_rels = {
                    n[len(PUBLIC_PREFIX) :]
                    for n in names
                    if n.startswith(PUBLIC_PREFIX) and not n.endswith("/") and len(n) > len(PUBLIC_PREFIX)
                }
                extra_in_ipa = sorted(ipa_public_rels - local_rel_set)

                if missing_in_ipa:
                    extra_errors.append(
                        f"Bundled www files missing in IPA Payload/App.app/public/: {missing_in_ipa}"
                    )
                if mismatched_files:
                    extra_errors.append(
                        f"Bundled www SHA-256 mismatch in IPA Payload/App.app/public/: "
                        f"{[m['path'] for m in mismatched_files]}"
                    )

                www_hash_check = {
                    "ok": len(missing_in_ipa) == 0 and len(mismatched_files) == 0,
                    "wwwDir": str(www_root),
                    "verifiedFileCount": verified_count,
                    "mismatchedFiles": mismatched_files,
                    "missingInIpa": missing_in_ipa,
                    "extraInIpa": extra_in_ipa,
                    "hasOtaBuiltinHashes": has_ota_hashes,
                }

        cap_cfg = {}
        cap_cfg_parse_error = None
        if cap_cfg_entry in name_set:
            try:
                cap_cfg = json.loads(zf.read(cap_cfg_entry).decode("utf-8"))
            except Exception as exc:
                cap_cfg_parse_error = str(exc)

        updater_cfg = (
            cap_cfg.get("plugins", {}).get("CapacitorUpdater")
            if isinstance(cap_cfg, dict) and isinstance(cap_cfg.get("plugins"), dict)
            else None
        )
        auto_update_val = updater_cfg.get("autoUpdate") if isinstance(updater_cfg, dict) else None
        stats_url_val = updater_cfg.get("statsUrl") if isinstance(updater_cfg, dict) else None
        config_valid = (
            isinstance(updater_cfg, dict)
            and auto_update_val is False
            and stats_url_val == ""
        )

        pkg_class_list = (
            cap_cfg.get("packageClassList")
            if isinstance(cap_cfg, dict) and isinstance(cap_cfg.get("packageClassList"), list)
            else []
        )
        in_pkg_class_list = any("CapacitorUpdaterPlugin" in str(cls) for cls in pkg_class_list)

        in_binary_symbols = (
            b"CapacitorUpdaterPlugin" in exec_bytes or b"CapgoUpdater" in exec_bytes
        )
        if not in_binary_symbols:
            for n in names:
                if n.startswith("Payload/App.app/Frameworks/") and not n.endswith("/"):
                    parts = n.split("/")
                    if len(parts) == 5 and parts[3].endswith(".framework"):
                        fw_bin_name = parts[3][: -len(".framework")]
                        if parts[4] == fw_bin_name:
                            fw_bytes = zf.read(n)
                            if b"CapacitorUpdaterPlugin" in fw_bytes or b"CapgoUpdater" in fw_bytes:
                                in_binary_symbols = True
                                break

        plugin_linked = in_pkg_class_list or in_binary_symbols
        updater_ok = config_valid and plugin_linked
        updater_plugin_check = {
            "ok": updater_ok,
            "configPresent": isinstance(updater_cfg, dict),
            "configValid": config_valid,
            "autoUpdate": auto_update_val,
            "statsUrl": stats_url_val,
            "packageClassList": pkg_class_list,
            "inPackageClassList": in_pkg_class_list,
            "inBinarySymbols": in_binary_symbols,
            "configParseError": cap_cfg_parse_error,
        }

        if require_updater_plugin and not updater_ok:
            if not config_valid:
                extra_errors.append(
                    "CapacitorUpdater config invalid in Payload/App.app/capacitor.config.json "
                    f"(expected autoUpdate=False and statsUrl='', got autoUpdate={auto_update_val!r}, statsUrl={stats_url_val!r})"
                )
            if not plugin_linked:
                extra_errors.append(
                    "CapacitorUpdaterPlugin missing from packageClassList and Mach-O binary/framework symbols"
                )

    bundle_id = plist_data.get("CFBundleIdentifier")
    short_version = plist_data.get("CFBundleShortVersionString")
    bundle_version = plist_data.get("CFBundleVersion")
    display_name = plist_data.get("CFBundleDisplayName")
    cam_desc = plist_data.get("NSCameraUsageDescription", "")
    motion_desc = plist_data.get("NSMotionUsageDescription", "")
    local_net_desc = plist_data.get("NSLocalNetworkUsageDescription", "")
    min_os = plist_data.get("MinimumOSVersion")
    orientations = plist_data.get("UISupportedInterfaceOrientations", [])
    required_device_caps = plist_data.get("UIRequiredDeviceCapabilities", [])

    errors: list[str] = []
    if bundle_id != "com.antigravity.spatialplayer":
        errors.append(f"Unexpected CFBundleIdentifier: {bundle_id}")
    if not short_version:
        errors.append("Missing CFBundleShortVersionString")
    if not bundle_version:
        errors.append("Missing CFBundleVersion")
    versioned_name_check = {
        "required": bool(require_versioned_name),
        "filename": ipa_path.name,
        "expectedFilename": (
            f"SpatialPlayer-v{short_version}-b{bundle_version}-unsigned.ipa"
            if short_version and bundle_version
            else None
        ),
        "matched": False,
    }
    m_ver = VERSIONED_IPA_NAME_RE.match(ipa_path.name)
    if m_ver:
        fn_ver, fn_build = m_ver.group(1), m_ver.group(2)
        if str(short_version or "") == fn_ver and str(bundle_version or "") == fn_build:
            versioned_name_check["matched"] = True
        else:
            errors.append(
                f"IPA filename version mismatch: filename={ipa_path.name} "
                f"(v{fn_ver}-b{fn_build}) != Info.plist (v{short_version}-b{bundle_version})"
            )
    elif require_versioned_name:
        errors.append(
            f"VERSIONED_PACKAGE_GUARD: Unversioned IPA filename rejected: {ipa_path.name!r} "
            f"(expected {versioned_name_check['expectedFilename']!r})"
        )
    if not cam_desc or not any("\u4e00" <= ch <= "\u9fff" for ch in cam_desc):
        errors.append(f"NSCameraUsageDescription missing or not Chinese: {cam_desc!r}")
    if magic != MH_MAGIC_64 or cputype != CPU_TYPE_ARM64:
        errors.append(f"Unexpected Mach-O header: magic=0x{magic:08x}, cputype=0x{cputype:08x}")
    if missing_web_assets:
        errors.append(f"Missing bundled web assets: {missing_web_assets}")
    if require_arkit:
        if not _has_device_capability(required_device_caps, "arkit"):
            errors.append(
                f"UIRequiredDeviceCapabilities missing 'arkit': {required_device_caps!r}"
            )
        orientations_list = orientations if isinstance(orientations, list) else []
        missing_landscape = [
            o for o in REQUIRED_LANDSCAPE_ORIENTATIONS if o not in orientations_list
        ]
        if missing_landscape:
            errors.append(
                "UISupportedInterfaceOrientations missing required landscape orientations "
                f"{missing_landscape}: got {orientations!r}"
            )
    errors.extend(extra_errors)

    out = {
        "ok": len(errors) == 0,
        "ipaPath": str(ipa_path),
        "ipaSizeBytes": size_bytes,
        "totalArchiveEntries": len(names),
        "unsignedNoCodeSignatureDir": not has_code_signature,
        "machO": {
            "magicHex": f"0x{magic:08x}",
            "cpuTypeHex": f"0x{cputype:08x}",
            "isArm64MachO64": magic == MH_MAGIC_64 and cputype == CPU_TYPE_ARM64,
        },
        "embeddedFrameworks": frameworks,
        "infoPlist": {
            "CFBundleIdentifier": bundle_id,
            "CFBundleDisplayName": display_name,
            "CFBundleShortVersionString": short_version,
            "CFBundleVersion": bundle_version,
            "MinimumOSVersion": min_os,
            "DTXcode": plist_data.get("DTXcode"),
            "DTXcodeBuild": plist_data.get("DTXcodeBuild"),
            "DTSDKName": plist_data.get("DTSDKName"),
            "DTSDKBuild": plist_data.get("DTSDKBuild"),
            "NSCameraUsageDescription": cam_desc,
            "NSMotionUsageDescription": motion_desc,
            "NSLocalNetworkUsageDescription": local_net_desc,
            "UISupportedInterfaceOrientations": orientations,
            "UIRequiredDeviceCapabilities": required_device_caps,
        },
        "missingWebAssets": missing_web_assets,
        "clientWebAssetsCheck": client_web_assets_check,
        "updaterPluginCheck": updater_plugin_check,
        "wwwHashCheck": www_hash_check,
        "versionedNameCheck": versioned_name_check,
        "errors": errors,
    }
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="Inspect unsigned SpatialPlayer iOS IPA")
    parser.add_argument("ipa", type=Path, help="Path to versioned SpatialPlayer-v<ver>-b<build>-unsigned.ipa")
    parser.add_argument(
        "--allow-unversioned-name",
        action="store_true",
        default=False,
        help="Debug-only escape hatch to allow inspecting an unversioned IPA filename",
    )
    parser.add_argument(
        "--verify-www-dir",
        type=Path,
        default=None,
        help="Verify SHA-256 of every file in <verify-www-dir> against Payload/App.app/public/",
    )
    parser.add_argument(
        "--require-updater-plugin",
        action="store_true",
        default=False,
        help="Verify @capgo/capacitor-updater config (autoUpdate=false, statsUrl='') and binary/plugin linkage",
    )
    parser.add_argument(
        "--require-arkit",
        action="store_true",
        default=False,
        help="Verify UIRequiredDeviceCapabilities includes 'arkit' and UISupportedInterfaceOrientations includes both LandscapeRight and LandscapeLeft",
    )
    parser.add_argument(
        "--require-4dgs-client",
        action="store_true",
        default=False,
        help="Verify required 4DGS client web assets exist under Payload/App.app/public/client/",
    )
    args = parser.parse_args()

    result = inspect_ipa(
        args.ipa,
        verify_www_dir=args.verify_www_dir,
        require_updater_plugin=args.require_updater_plugin,
        require_arkit=args.require_arkit,
        require_4dgs_client=args.require_4dgs_client,
        require_versioned_name=not args.allow_unversioned_name,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if not result["ok"]:
        print(f"IPA_INSPECT FAIL: {result['errors']}", file=sys.stderr)
        return 1
    print("IPA_INSPECT PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
