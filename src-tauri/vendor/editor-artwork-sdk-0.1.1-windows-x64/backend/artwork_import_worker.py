"""One-shot, isolated design-file rasterizer used by the Rust import endpoint.

Run with an isolated interpreter: python -I -c <this source> --format pdf --page 1
Input is the raw file on stdin. Success writes one JSON metadata line, then PNG
bytes. Failure writes one JSON error line only and exits with 2 (input), 3
(dependency/configuration) or 4 (resource limit). No user paths or decoder details
are returned. This process never saves, executes, or extracts document attachments.
"""

import argparse
import io
import json
import logging
import math
import os
import re
import struct
import sys
import warnings

MAX_INPUT_BYTES = 35 * 1024 * 1024
MAX_OUTPUT_BYTES = 12 * 1024 * 1024
MAX_PIXELS = 40_000_000
MAX_DIMENSION = 12_000
MAX_PAGES = 100
MEMORY_BYTES = 1536 * 1024 * 1024
PSD_ALLOCATION_BYTES = 512 * 1024 * 1024


class ImportFailure(Exception):
    def __init__(self, code, message, exit_code=2):
        super().__init__(message)
        self.code = {
            "CONVERTER_UNAVAILABLE": "ARTWORK_IMPORT_UNAVAILABLE",
            "FILE_TOO_LARGE": "ARTWORK_IMPORT_LIMIT",
            "OUTPUT_TOO_LARGE": "ARTWORK_IMPORT_LIMIT",
            "RESOURCE_LIMIT": "ARTWORK_IMPORT_LIMIT",
            "IMAGE_TOO_LARGE": "ARTWORK_IMPORT_LIMIT",
            "TOO_MANY_PAGES": "ARTWORK_IMPORT_LIMIT",
            "INVALID_PAGE": "INVALID_ARTWORK_PAGE",
            "PDF_PASSWORD_REQUIRED": "ARTWORK_PASSWORD_REQUIRED",
        }.get(code, code)
        self.message = message
        self.exit_code = exit_code


class LimitedOutput(io.BytesIO):
    def write(self, value):
        if max(len(self.getbuffer()), self.tell() + len(value)) > MAX_OUTPUT_BYTES:
            raise ImportFailure("OUTPUT_TOO_LARGE", "The converted image exceeds 12 MiB. Reduce the artwork size and try again.", 4)
        return super().write(value)


def apply_process_limits():
    # numpy must not start a machine-sized BLAS pool in each short-lived worker.
    for key in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
        os.environ[key] = "1"
    if sys.platform.startswith("linux"):
        import resource

        for kind, limit in (
            (resource.RLIMIT_AS, MEMORY_BYTES),
            (resource.RLIMIT_CPU, 90),
            (resource.RLIMIT_FSIZE, 32 * 1024 * 1024),
            (resource.RLIMIT_NOFILE, 32),
            (resource.RLIMIT_CORE, 0),
        ):
            _soft, hard = resource.getrlimit(kind)
            value = min(limit, hard) if hard != resource.RLIM_INFINITY else limit
            resource.setrlimit(kind, (value, value))


def drop_process_privileges():
    if not sys.platform.startswith("linux"):
        return
    import ctypes

    # For a root-hosted service, the parser itself runs as the unprivileged
    # numeric nobody user, with no supplementary groups. The renderer venv and
    # system fonts must be readable/traversable by that uid (see deployment doc).
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise RuntimeError("Cannot isolate document converter")
    if os.geteuid() == 0:
        os.setgroups([])
        os.setgid(65534)
        os.setuid(65534)


def checked_dimensions(width, height):
    if not (isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0):
        raise ImportFailure("INVALID_DIMENSIONS", "This document has invalid artwork dimensions.")
    if width > MAX_DIMENSION or height > MAX_DIMENSION or width * height > MAX_PIXELS:
        raise ImportFailure("IMAGE_TOO_LARGE", "Artwork must be at most 12,000 pixels per side and 40 megapixels.", 4)


def render_pdf(data, source_format, page_number):
    # AI's supported interchange representation is a genuine PDF. Never send a
    # PostScript AI file to a general-purpose interpreter or shell.
    if b"%PDF-" not in data[:1024]:
        if source_format == "ai":
            raise ImportFailure("AI_PDF_COMPATIBILITY_REQUIRED", "Save this AI file with Create PDF Compatible File enabled, or export it as PDF.")
        raise ImportFailure("INVALID_PDF", "This file is not a valid PDF document.")
    import pypdfium2 as pdfium

    try:
        document = pdfium.PdfDocument(data)
    except pdfium.PdfiumError as error:
        if getattr(error, "err_code", None) in (4, 5):
            raise ImportFailure("PDF_PASSWORD_REQUIRED", "This PDF is protected. Export an unlocked copy and upload it again.") from None
        raise ImportFailure("INVALID_PDF", "This PDF or PDF-compatible AI file cannot be read. Export it again and retry.") from None
    with document:
        # Form widgets can carry visible authored appearances that a plain
        # page render omits. Do not silently return incomplete artwork, and do
        # not initialize active form handling merely to reconstruct those fields.
        if document.get_formtype() != pdfium.raw.FORMTYPE_NONE:
            raise ImportFailure("ARTWORK_FORM_FLATTEN_REQUIRED", "Flatten PDF form fields before uploading, or export as PNG.")
        page_count = len(document)
        if page_count < 1:
            raise ImportFailure("EMPTY_DOCUMENT", "This document does not contain any pages.")
        if page_count > MAX_PAGES:
            raise ImportFailure("TOO_MANY_PAGES", "Choose a document with at most 100 pages.", 4)
        if page_number < 1 or page_number > page_count:
            raise ImportFailure("INVALID_PAGE", "Choose a page that exists in this document.")
        page = document[page_number - 1]
        try:
            if source_format == "ai":
                # Illustrator can store an actual PDF whose only artwork is
                # this compatibility warning. Its PDF signature alone does
                # not mean the design was included. Inspect this page only,
                # with a bounded amount of native text (no OCR or actions).
                text_page = page.get_textpage()
                try:
                    text = text_page.get_text_range(0, min(text_page.count_chars(), 8192))
                finally:
                    text_page.close()
                normalized = " ".join(re.sub(r"[^a-z]+", " ", text.casefold()).split())
                if "adobe illustrator file that was saved without pdf content" in normalized:
                    raise ImportFailure("AI_PDF_COMPATIBILITY_REQUIRED", "Save this AI file with Create PDF Compatible File enabled, or export it as PDF.")
            width, height = page.get_size()
            if not all(math.isfinite(value) and value > 0 for value in (width, height)):
                raise ImportFailure("INVALID_DIMENSIONS", "This document has invalid artwork dimensions.")
            # Render at up to 300 dpi, respecting the same hard pixel budget as
            # PSD. Ceil rounding must remain within the bounds too.
            scale = min(300 / 72, (MAX_DIMENSION - 1) / width, (MAX_DIMENSION - 1) / height,
                        math.sqrt((MAX_PIXELS - MAX_DIMENSION * 2) / (width * height)))
            if not math.isfinite(scale) or scale <= 0:
                raise ImportFailure("INVALID_DIMENSIONS", "This document has invalid artwork dimensions.")
            checked_dimensions(math.ceil(width * scale), math.ceil(height * scale))
            # No init_forms(), JavaScript, document actions or attachments. Page
            # contents (images, vectors and text) render together as the design.
            bitmap = page.render(scale=scale, fill_color=(0, 0, 0, 0),
                                 may_draw_forms=False, draw_annots=True,
                                 limit_image_cache=True)
            try:
                image = bitmap.to_pil().convert("RGBA")
            finally:
                bitmap.close()
            checked_dimensions(*image.size)
            return image, page_count
        finally:
            page.close()


def render_psd(data, page_number):
    if page_number != 1:
        raise ImportFailure("INVALID_PAGE", "A PSD document is imported as one merged artwork.")
    if len(data) < 26 or data[:4] != b"8BPS":
        raise ImportFailure("INVALID_PSD", "This file is not a valid PSD document.")
    version = struct.unpack_from(">H", data, 4)[0]
    if version != 1:
        raise ImportFailure("UNSUPPORTED_PSD", "Upload a PSD file. Large Document Format (PSB) is not supported.")
    channels, height, width, depth, mode = struct.unpack_from(">HIIHH", data, 12)
    checked_dimensions(width, height)
    if depth not in (8, 16, 32) or not 1 <= channels <= 56 or mode not in (0, 1, 2, 3, 4, 9):
        raise ImportFailure("UNSUPPORTED_PSD", "Export this PSD in RGB, CMYK, grayscale or Lab color mode and retry.")
    from psd_tools import ParseLimits, PSDImage

    limits = ParseLimits(max_read_bytes=MAX_INPUT_BYTES, max_total_bytes=128 * 1024 * 1024,
                         max_objects=100_000, max_nesting_depth=32)
    psd = PSDImage.open(io.BytesIO(data), parse_limits=limits, max_alloc_bytes=PSD_ALLOCATION_BYTES)
    if not psd.has_preview():
        raise ImportFailure("PSD_MERGED_PREVIEW_REQUIRED", "Save this PSD with Maximize Compatibility enabled, then upload it again.")
    # The authored merged image preserves Photoshop's blend modes, text,
    # adjustments and layer effects; recompositing unsupported effects does not.
    image = psd.topil(apply_icc=True)
    if image is None:
        raise ImportFailure("PSD_MERGED_PREVIEW_REQUIRED", "Save this PSD with Maximize Compatibility enabled, then upload it again.")
    # Pillow cannot attach alpha to CMYK/Lab directly. topil() therefore drops
    # it when no embedded ICC profile converted the composite to RGB first.
    # Recover only a channel identified as merged transparency (not spot data).
    alpha = None
    if "A" not in image.getbands():
        from psd_tools.api.utils import get_transparency_index, has_transparency
        if has_transparency(psd):
            alpha = psd.topil(channel=get_transparency_index(psd), apply_icc=False)
    if image.mode == "LAB":
        from PIL import ImageCms
        image = ImageCms.profileToProfile(image, ImageCms.createProfile("LAB"),
                                         ImageCms.createProfile("sRGB"), outputMode="RGB")
    image = image.convert("RGBA")
    if alpha is not None:
        image.putalpha(alpha)
        alpha.close()
    checked_dimensions(*image.size)
    return image, 1


def convert(data, source_format, page_number):
    if not data:
        raise ImportFailure("EMPTY_FILE", "Choose a non-empty PSD, AI or PDF file.")
    if len(data) > MAX_INPUT_BYTES:
        raise ImportFailure("FILE_TOO_LARGE", "The document must be no larger than 35 MiB.", 4)
    if source_format not in ("pdf", "ai", "psd"):
        raise ImportFailure("UNSUPPORTED_FORMAT", "Choose a PSD, AI or PDF file.")
    from PIL import Image
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    try:
        image, page_count = render_psd(data, page_number) if source_format == "psd" else render_pdf(data, source_format, page_number)
        with image:
            output = LimitedOutput()
            image.save(output, format="PNG", compress_level=6)
            png = output.getvalue()
            return {"width": image.width, "height": image.height, "page": page_number,
                    "pageCount": page_count, "sourceFormat": source_format}, png
    except ImportFailure:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning, MemoryError):
        raise ImportFailure("RESOURCE_LIMIT", "This artwork requires too much memory. Reduce its dimensions and try again.", 4) from None
    except ImportError:
        raise
    except Exception:
        raise ImportFailure("INVALID_DOCUMENT", "This document cannot be converted. Export a compatible PSD or PDF and retry.") from None


def main(argv=None):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--format", required=True, choices=("pdf", "ai", "psd"))
    parser.add_argument("--page", type=int, default=1)
    args = parser.parse_args(argv)
    logging.disable(logging.CRITICAL)
    warnings.filterwarnings("ignore")
    try:
        apply_process_limits()
        # Load native libraries before changing uid; any later lazy module read
        # still needs the converter venv to be world-readable and traversable.
        from PIL import Image
        if args.format == "psd":
            import psd_tools
        else:
            import pypdfium2
        drop_process_privileges()
        data = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        metadata, png = convert(data, args.format, args.page)
        sys.stdout.buffer.write(json.dumps(metadata, separators=(",", ":")).encode("utf-8") + b"\n")
        sys.stdout.buffer.write(png)
        sys.stdout.buffer.flush()
        return 0
    except ImportFailure as error:
        failure = error
    except ImportError:
        failure = ImportFailure("CONVERTER_UNAVAILABLE", "Document import is temporarily unavailable. Try a PNG or JPEG file instead.", 3)
    except MemoryError:
        failure = ImportFailure("RESOURCE_LIMIT", "This artwork requires too much memory. Reduce its dimensions and try again.", 4)
    except Exception:
        failure = ImportFailure("CONVERTER_UNAVAILABLE", "Document import is temporarily unavailable. Try a PNG or JPEG file instead.", 3)
    sys.stdout.buffer.write(json.dumps({"error": failure.message, "code": failure.code}, separators=(",", ":")).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()
    return failure.exit_code


if __name__ == "__main__":
    sys.exit(main())
