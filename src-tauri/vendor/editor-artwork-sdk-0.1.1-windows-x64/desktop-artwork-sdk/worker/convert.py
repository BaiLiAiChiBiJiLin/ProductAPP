"""Local one-file converter. The desktop caller supplies bytes on stdin."""

import argparse
import io
import json
import logging
import sys
import warnings

from PIL import Image, ImageCms, ImageOps

from artwork_import_worker import (
    MAX_INPUT_BYTES,
    MAX_PIXELS,
    ImportFailure,
    LimitedOutput,
    apply_process_limits,
    checked_dimensions,
    convert,
)


def convert_raster(data, source_format):
    expected = {"jpeg": "JPEG", "webp": "WEBP"}[source_format]
    with Image.open(io.BytesIO(data), formats=[expected]) as source:
        checked_dimensions(*source.size)
        with ImageOps.exif_transpose(source) as oriented:
            checked_dimensions(*oriented.size)
            profile = oriented.info.get("icc_profile")
            png_settings = {"icc_profile": profile} if profile else {}
            if oriented.mode == "CMYK":
                srgb = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB"))
                if profile:
                    try:
                        rgb = ImageCms.profileToProfile(
                            oriented, ImageCms.ImageCmsProfile(io.BytesIO(profile)),
                            srgb, outputMode="RGB",
                        )
                    except ImageCms.PyCMSError:
                        raise ImportFailure(
                            "ARTWORK_COLOR_PROFILE_FAILED", "Export this image as an sRGB PNG."
                        ) from None
                else:
                    rgb = oriented.convert("RGB")
                converted = rgb
                png_settings = {"icc_profile": srgb.tobytes()}
            else:
                converted = oriented
            try:
                with LimitedOutput() as output:
                    exif = oriented.info.get("exif")
                    if exif:
                        png_settings["exif"] = exif
                    converted.save(output, format="PNG", compress_level=6, **png_settings)
                    return {"width": converted.width, "height": converted.height}, output.getvalue()
            finally:
                if converted is not oriented:
                    converted.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--format", required=True, choices=("jpeg", "webp", "psd", "pdf", "ai"))
    args = parser.parse_args()
    logging.disable(logging.CRITICAL)
    apply_process_limits()
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    try:
        data = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if not data or len(data) > MAX_INPUT_BYTES:
            raise ImportFailure("FILE_TOO_LARGE", "Choose a nonempty artwork file up to 35 MiB.", 4)
        if args.format in ("jpeg", "webp"):
            header, png = convert_raster(data, args.format)
        else:
            header, png = convert(data, args.format, 1)
    except ImportFailure as error:
        header = {"code": error.code, "error": error.message}
        status = error.exit_code
    except (Image.DecompressionBombError, Image.DecompressionBombWarning, MemoryError):
        header = {"code": "ARTWORK_IMPORT_LIMIT", "error": "Artwork exceeds the conversion limits."}
        status = 4
    except ImportError:
        header = {"code": "ARTWORK_IMPORT_UNAVAILABLE", "error": "The bundled converter is incomplete."}
        status = 3
    except Exception:
        header = {"code": "INVALID_DOCUMENT", "error": "The artwork could not be decoded in the selected format."}
        status = 2
    else:
        status = 0
    sys.stdout.buffer.write(json.dumps(header, separators=(",", ":")).encode("utf-8") + b"\n")
    if status == 0:
        sys.stdout.buffer.write(png)
    return status


if __name__ == "__main__":
    sys.exit(main())
