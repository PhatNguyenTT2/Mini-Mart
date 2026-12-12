#!/usr/bin/env python3
"""Fetch/verify clean local product images and update local minimart_catalog URLs.

- Fetches 67 real product packshots from MM Mega Market Vietnam GraphQL API.
- Uses 10 curated studio packshots already placed in backend/uploads/product-images/.
- Maps all 5,200 products and 54 categories in local `minimart_catalog` to `/api/media/products/<file>`.
- Never modifies seed-5000.sql (preserves benchmark v5 hash).
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import re
import subprocess
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

SCRIPT_DIR = Path(__file__).resolve().parent
BACKEND_DIR = SCRIPT_DIR.parent
DEFAULT_OUTPUT_DIR = BACKEND_DIR / "uploads" / "product-images"

POSTGRES_CONTAINER = "minimart-data-postgres-1"
CATALOG_DB = "minimart_catalog"
DB_USER = "minimart"

MM_GRAPHQL_URL = "https://online.mmvietnam.com/graphql"
MEDIA_URL_PREFIX = "/api/media/products/"
MIN_IMAGE_BYTES = 2048
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"

ALLOWED_EXTS = (".png", ".webp", ".jpg", ".jpeg")
CONTENT_TYPE_TO_EXT = {
    "image/webp": ".webp",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
}


@dataclass(frozen=True)
class ProductImageSpec:
    slug: str
    category_id: int
    vendor: str
    db_substr: str
    source: str  # "mm" | "local"
    query: str = ""
    req_sets: tuple[frozenset[str], ...] = ()
    forbid_tokens: frozenset[str] = frozenset()
    extra_check: Callable[[frozenset[str]], bool] | None = None


def norm_text(text: str) -> str:
    nfd = unicodedata.normalize("NFD", text.lower())
    stripped = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")
    return stripped.replace("đ", "d")


def tokenize(text: str) -> frozenset[str]:
    return frozenset(re.findall(r"[a-z0-9]+", norm_text(text)))


def _has_basa(tokens: frozenset[str]) -> bool:
    return "basa" in tokens or ("ba" in tokens and "sa" in tokens)


SPECS: tuple[ProductImageSpec, ...] = (
    # --- 67 products fetched from MM Mega Market Vietnam ---
    ProductImageSpec("thit-ba-chi-heo", 2, "C.P", "ba chi heo", "mm", "ba chỉ heo", (frozenset({"ba", "roi"}), frozenset({"heo"})), frozenset({"lau", "xong", "khoi", "kho", "uop", "sot", "chay"})),
    ProductImageSpec("suon-non-heo", 2, "Vissan", "suon non heo", "mm", "sườn non heo", (frozenset({"suon"}), frozenset({"heo"})), frozenset({"chay", "sot", "uop", "lau", "mi"})),
    ProductImageSpec("ba-chi-bo-my", 3, "Excelsior", "ba chi bo", "local"),
    ProductImageSpec("bap-bo-uc", 3, "Pacow", "bap bo", "mm", "bắp bò", (frozenset({"bap"}), frozenset({"bo"})), frozenset({"xong", "khoi", "kho", "lau", "cha", "gio"})),
    ProductImageSpec("thit-dui-bo", 3, "Vissan", "dui bo", "mm", "đùi bò", (frozenset({"dui"}), frozenset({"bo"})), frozenset({"kho", "xong", "khoi", "lau", "cha"})),
    ProductImageSpec("canh-ga-tuoi", 4, "Ba Huân", "canh ga", "mm", "cánh gà", (frozenset({"canh"}), frozenset({"ga"})), frozenset({"uop", "chien", "nuong", "sot", "xong"})),
    ProductImageSpec("dui-ga-goc-tu", 4, "C.P", "dui ga", "mm", "đùi gà góc tư", (frozenset({"dui"}), frozenset({"ga"})), frozenset({"uop", "chien", "nuong", "nam", "xong"})),
    ProductImageSpec("uc-ga-phi-le", 4, "C.P", "uc ga", "mm", "ức gà phi lê", (frozenset({"uc"}), frozenset({"ga"})), frozenset({"uop", "xong", "khoi", "vien", "cha"})),
    ProductImageSpec("ca-basa-cat-khuc", 5, "BHX Fresh", "ca basa", "mm", "cá ba sa", (frozenset({"ca"}),), frozenset({"sate", "uop", "kho", "tam", "cha", "vien"}), _has_basa),
    ProductImageSpec("tom-the", 5, "BHX Fresh", "tom the", "mm", "tôm thẻ", (frozenset({"tom"}),), frozenset({"sot", "uop", "mi", "chao", "snack", "banh", "cha", "vien", "muc"})),
    ProductImageSpec("trung-ga-ba-huan", 6, "Ba Huân", "trung ga", "mm", "trứng gà ba huân", (frozenset({"trung"}), frozenset({"ga"})), frozenset({"banh", "mi", "sua", "sot", "muoi", "bac"})),
    ProductImageSpec("trung-vit-vtd", 6, "Vĩnh Thành Đạt", "trung vit", "mm", "trứng vịt", (frozenset({"trung"}), frozenset({"vit"})), frozenset({"muoi", "bac", "thao", "banh"})),
    ProductImageSpec("cam-sanh", 8, "BHX Farm", "cam sanh", "mm", "cam sành", (frozenset({"cam"}), frozenset({"sanh"})), frozenset({"nuoc", "ep", "sua", "keo", "tra"})),
    ProductImageSpec("tao-fuji", 8, "US Apple", "tao fuji", "mm", "táo fuji", (frozenset({"tao"}), frozenset({"fuji"})), frozenset({"nuoc", "ep", "giam", "keo", "banh"})),
    ProductImageSpec("cai-thia", 9, "BHX Farm", "cai thia", "mm", "cải thìa", (frozenset({"cai"}), frozenset({"thia"})), frozenset({"hat", "giong", "muoi"})),
    ProductImageSpec("rau-muong", 9, "BHX Farm", "rau muong", "mm", "rau muống", (frozenset({"muong"}),), frozenset({"hat", "giong", "nuoc", "xao"})),
    ProductImageSpec("ca-rot", 10, "BHX Farm", "ca rot", "mm", "cà rốt", (frozenset({"rot"}),), frozenset({"nuoc", "ep", "banh", "sua", "chao", "mi", "sot", "hat"})),
    ProductImageSpec("khoai-tay", 10, "BHX Farm", "khoai tay", "mm", "khoai tây", (frozenset({"khoai"}), frozenset({"tay"})), frozenset({"snack", "chien", "banh", "mi", "bot", "sot", "bim"})),
    ProductImageSpec("nam-kim-cham", 11, "Biovegi", "nam kim cham", "mm", "nấm kim châm", (frozenset({"kim"}), frozenset({"cham"})), frozenset({"lau", "sot", "mi"})),
    ProductImageSpec("nam-dui-ga", 11, "Biovegi", "nam dui ga", "local"),
    ProductImageSpec("dau-an-simply", 14, "Simply", "simply", "mm", "dầu đậu nành simply", (frozenset({"dau"}), frozenset({"simply"}))),
    ProductImageSpec("dau-an-tuong-an", 14, "Tường An", "tuong an", "mm", "dầu ăn tường an 1 lít", (frozenset({"dau"}), frozenset({"tuong"})), frozenset({"bo", "margarine", "me"})),
    ProductImageSpec("nuoc-mam-chinsu", 15, "Masan", "chin-su", "mm", "nước mắm chin su", (frozenset({"mam"}), frozenset({"chin", "chinsu"})), frozenset({"tuong"})),
    ProductImageSpec("nuoc-mam-nam-ngu", 15, "Masan", "nam ngu", "mm", "nước mắm nam ngư", (frozenset({"mam"}), frozenset({"ngu"}))),
    ProductImageSpec("nuoc-tuong-maggi", 16, "Nestlé", "maggi", "mm", "nước tương maggi", (frozenset({"tuong"}), frozenset({"maggi"})), frozenset({"hao", "nem"})),
    ProductImageSpec("duong-bien-hoa", 17, "Biên Hòa", "bien hoa", "mm", "đường biên hòa", (frozenset({"duong"}), frozenset({"bien"}))),
    ProductImageSpec("bot-ngot-ajinomoto", 18, "Ajinomoto", "ajinomoto", "mm", "bột ngọt ajinomoto", (frozenset({"ajinomoto"}), frozenset({"ngot"})), frozenset({"nem", "mayonnaise"})),
    ProductImageSpec("hat-nem-knorr", 18, "Knorr", "knorr", "mm", "hạt nêm knorr", (frozenset({"knorr"}), frozenset({"nem"})), frozenset({"tuong", "sot"})),
    ProductImageSpec("gao-neptune-st25", 27, "Neptune", "neptune", "mm", "gạo st25 neptune", (frozenset({"gao"}), frozenset({"neptune", "st25"})), frozenset({"banh", "bun", "pho", "dau"})),
    ProductImageSpec("gao-thom-lai", 27, "VinaFood", "gao thom", "mm", "gạo thơm lài", (frozenset({"gao"}), frozenset({"thom", "lai"})), frozenset({"banh", "bun", "pho", "nuoc", "sua"})),
    ProductImageSpec("xuc-xich-vissan", 28, "Vissan", "xuc xich", "mm", "xúc xích vissan", (frozenset({"xuc"}), frozenset({"vissan"}))),
    ProductImageSpec("mi-hao-hao", 42, "Acecook", "hao hao", "mm", "mì hảo hảo tôm chua cay", (frozenset({"mi"}), frozenset({"hao"})), frozenset({"muoi", "chao", "pho"})),
    ProductImageSpec("mi-ly-omachi", 42, "Omachi", "omachi", "mm", "mì omachi bò hầm", (frozenset({"omachi"}),), frozenset({"xuc"})),
    ProductImageSpec("mi-3-mien", 42, "Uniben", "3 mien", "mm", "mì 3 miền", (frozenset({"mi"}), frozenset({"mien"})), frozenset({"chao", "pho"})),
    ProductImageSpec("chao-cay-thi", 45, "Cây Thị", "cay thi", "mm", "cháo tươi cây thị", (frozenset({"chao"}), frozenset({"thi"}))),
    ProductImageSpec("chao-vifon", 45, "Vifon", "vifon", "mm", "cháo vifon", (frozenset({"chao"}), frozenset({"vifon"})), frozenset({"mi", "pho", "bun"})),
    ProductImageSpec("sua-tuoi-th", 52, "TH True Milk", "th true milk", "mm", "sữa tươi th true milk", (frozenset({"sua"}), frozenset({"true", "th"})), frozenset({"chua", "hat", "tra", "nuoc"})),
    ProductImageSpec("sua-tuoi-vinamilk", 52, "Vinamilk", "vinamilk", "mm", "sữa tươi vinamilk có đường", (frozenset({"sua"}), frozenset({"vinamilk"})), frozenset({"chua", "dac", "bot", "dau", "ong", "chuoi", "socola"})),
    ProductImageSpec("nuoc-lavie", 70, "La Vie", "la vie", "mm", "nước khoáng la vie 500ml", (frozenset({"lavie", "vie"}),), frozenset({"bia"})),
    ProductImageSpec("nuoc-aquafina", 70, "Suntory PepsiCo", "aquafina", "mm", "aquafina 500ml", (frozenset({"aquafina"}),)),
    ProductImageSpec("bia-heineken-silver", 71, "Heineken", "heineken", "mm", "bia heineken silver", (frozenset({"heineken"}),)),
    ProductImageSpec("bia-saigon-special", 71, "SABECO", "saigon", "mm", "bia saigon special", (frozenset({"bia"}), frozenset({"saigon"}))),
    ProductImageSpec("bia-tiger-crystal", 71, "Tiger", "tiger", "mm", "bia tiger crystal", (frozenset({"bia"}), frozenset({"tiger"}))),
    ProductImageSpec("nuoc-ngot-coca-cola", 73, "Coca Cola", "coca cola", "mm", "coca cola lon", (frozenset({"coca"}),), frozenset({"nhat"})),
    ProductImageSpec("nuoc-ngot-pepsi", 73, "PepsiCo", "pepsi", "mm", "nước ngọt pepsi", (frozenset({"pepsi"}),)),
    ProductImageSpec("pocari-sweat", 74, "Pocari Sweat", "pocari", "mm", "pocari sweat", (frozenset({"pocari"}),)),
    ProductImageSpec("redbull", 74, "RedBull", "redbull", "mm", "red bull", (frozenset({"red"}), frozenset({"bull"}))),
    ProductImageSpec("sting-dau", 74, "Sting", "sting", "mm", "nước tăng lực sting dâu", (frozenset({"sting"}),)),
    ProductImageSpec("nuoc-yen-sanest", 75, "Sanest", "sanest", "mm", "nước yến sanest", (frozenset({"yen"}), frozenset({"sanest"}))),
    ProductImageSpec("soju-chum-churum", 79, "Lotte", "soju", "mm", "rượu soju", (frozenset({"soju"}),)),
    ProductImageSpec("snack-lays", 94, "Lay's", "lay", "mm", "lay's", (frozenset({"lay", "lays"}),), frozenset({"dau", "banh", "keo"})),
    ProductImageSpec("snack-oishi", 94, "Oishi", "oishi", "local"),
    ProductImageSpec("keo-haribo", 99, "Haribo", "haribo", "mm", "kẹo dẻo haribo", (frozenset({"haribo"}),)),
    ProductImageSpec("keo-chupa-chups", 99, "Perfetti Van Melle", "chupa chups", "mm", "kẹo chupa chups", (frozenset({"chupa"}),)),
    ProductImageSpec("keo-compass", 100, "Compass", "compass", "local"),
    ProductImageSpec("keo-lotte-xylitol", 100, "Lotte", "xylitol", "mm", "xylitol", (frozenset({"xylitol"}),)),
    ProductImageSpec("socola-snickers", 107, "Mars", "snickers", "mm", "snickers", (frozenset({"snickers"}),)),
    ProductImageSpec("bvs-diana", 109, "Diana", "diana", "mm", "băng vệ sinh diana ban đêm", (frozenset({"diana"}),), frozenset({"mama", "tampon"})),
    ProductImageSpec("bvs-kotex", 109, "Kotex", "kotex", "mm", "băng vệ sinh kotex ban đêm", (frozenset({"kotex"}),), frozenset({"tampon"})),
    ProductImageSpec("dau-goi-cocoon", 111, "Cocoon", "cocoon", "local"),
    ProductImageSpec("dau-goi-sunsilk", 111, "Unilever", "sunsilk", "mm", "dầu gội sunsilk", (frozenset({"sunsilk"}), frozenset({"goi"})), frozenset({"xa"})),
    ProductImageSpec("giay-vs-an-an", 120, "An An", "an an", "mm", "giấy vệ sinh an an", (frozenset({"giay"}), frozenset({"an"})), frozenset({"khan", "uot", "lau"})),
    ProductImageSpec("giay-vs-pulppy", 120, "Pulppy", "pulppy", "mm", "giấy vệ sinh pulppy", (frozenset({"giay"}), frozenset({"pulppy"})), frozenset({"khan", "hop", "an"})),
    ProductImageSpec("sap-xmen", 128, "X-Men", "x-men", "mm", "sáp vuốt tóc x-men", (frozenset({"men", "xmen"}), frozenset({"sap", "keo", "gel", "toc"})), frozenset({"goi", "tam", "lan", "xit"})),
    ProductImageSpec("ta-bobby", 171, "Bobby", "bobby", "mm", "tã quần bobby", (frozenset({"bobby"}), frozenset({"ta"})), frozenset({"khan", "uot"})),
    ProductImageSpec("ta-huggies", 171, "Huggies", "huggies", "mm", "tã huggies", (frozenset({"huggies"}), frozenset({"ta"})), frozenset({"khan", "uot"})),
    ProductImageSpec("sua-bot-frisolac", 172, "Friso", "frisolac", "local"),
    ProductImageSpec("sua-bot-enfamil", 172, "Mead Johnson", "enfamil", "mm", "enfa", (frozenset({"enfa", "enfamil", "enfagrow"}),)),
    ProductImageSpec("pate-meo", 176, "Me-O", "me-o", "mm", "me-o", (frozenset({"me", "meo"}),), frozenset({"cho", "sua", "banh"})),
    ProductImageSpec("hat-whiskas", 176, "Whiskas", "whiskas", "mm", "whiskas", (frozenset({"whiskas"}),)),
    ProductImageSpec("bcs-ok", 181, "OK", "bao cao su", "local"),
    ProductImageSpec("mieng-dan-ha-sot", 182, "Cooltite", "ha sot", "local"),
    ProductImageSpec("dau-gio-xanh", 182, "Thiên Thảo", "dau gio", "local"),
    ProductImageSpec("than-bbq", 186, "BBQ Clean", "than khong khoi", "local"),
    ProductImageSpec("con-thach", 186, "Việt Mỹ", "con thach", "mm", "cồn khô", (frozenset({"con"}), frozenset({"kho", "thach", "nuong"})), frozenset({"doi", "tay", "rua", "y"})),
    ProductImageSpec("cay-lan-bui-scotch", 187, "3M Scotch-Brite", "lan bui", "mm", "cây lăn bụi scotch brite", (frozenset({"lan"}), frozenset({"bui"}))),
    ProductImageSpec("choi-lau-nha-sunhouse", 187, "Sunhouse", "choi lau nha", "mm", "cây lau nhà", (frozenset({"lau"}), frozenset({"cay", "nha", "bo"})), frozenset({"nuoc", "khan", "tui", "giay"})),
)

# Parent categories (14) + Leaf categories (40) = all 54 categories
PARENT_CATEGORY_SLUGS: dict[int, str] = {
    1: "thit-ba-chi-heo",
    7: "cam-sanh",
    13: "dau-an-simply",
    26: "gao-neptune-st25",
    41: "mi-hao-hao",
    51: "sua-tuoi-vinamilk",
    69: "bia-heineken-silver",
    87: "snack-lays",
    108: "dau-goi-sunsilk",
    137: "giay-vs-pulppy",
    170: "ta-bobby",
    175: "hat-whiskas",
    180: "dau-gio-xanh",
    185: "than-bbq",
}


def build_category_slug_map() -> dict[int, str]:
    mapping = dict(PARENT_CATEGORY_SLUGS)
    for spec in SPECS:
        mapping.setdefault(spec.category_id, spec.slug)
    return mapping


def run_psql_query(sql: str) -> str:
    cmd = [
        "docker", "exec", POSTGRES_CONTAINER,
        "psql", "-U", DB_USER, "-d", CATALOG_DB,
        "-v", "ON_ERROR_STOP=1", "-t", "-A", "-F", "\t", "-c", sql,
    ]
    return subprocess.check_output(cmd, text=True, encoding="utf-8")


def run_psql_script(sql: str) -> str:
    cmd = [
        "docker", "exec", "-i", POSTGRES_CONTAINER,
        "psql", "-U", DB_USER, "-d", CATALOG_DB,
        "-v", "ON_ERROR_STOP=1",
    ]
    return subprocess.check_output(cmd, input=sql, text=True, encoding="utf-8")


def load_catalog_rows() -> tuple[list[tuple[int, int, str, str]], list[tuple[int, str]]]:
    prod_out = run_psql_query(
        "SELECT id, category_id, vendor, name FROM product ORDER BY id;"
    )
    products: list[tuple[int, int, str, str]] = []
    for line in prod_out.splitlines():
        if not line.strip():
            continue
        pid, cid, vendor, name = line.split("\t", 3)
        products.append((int(pid), int(cid), vendor, name))

    cat_out = run_psql_query("SELECT id, name FROM category ORDER BY id;")
    categories: list[tuple[int, str]] = []
    for line in cat_out.splitlines():
        if not line.strip():
            continue
        cid, cname = line.split("\t", 1)
        categories.append((int(cid), cname))
    return products, categories


def classify_products(
    products: list[tuple[int, int, str, str]]
) -> tuple[dict[int, str], dict[str, int]]:
    product_slug: dict[int, str] = {}
    counts: dict[str, int] = {s.slug: 0 for s in SPECS}
    unmatched: list[tuple[int, int, str, str]] = []

    for pid, cid, vendor, name in products:
        normalized_name = norm_text(name)
        matched_slug = None
        for spec in SPECS:
            if spec.category_id == cid and spec.vendor == vendor and spec.db_substr in normalized_name:
                matched_slug = spec.slug
                break
        if matched_slug is None:
            unmatched.append((pid, cid, vendor, name))
        else:
            product_slug[pid] = matched_slug
            counts[matched_slug] += 1

    if unmatched:
        sample = unmatched[:5]
        raise RuntimeError(f"{len(unmatched)} products could not be matched to a spec: {sample}")
    return product_slug, counts


def query_mm_product(spec: ProductImageSpec) -> tuple[str, str]:
    gql = (
        '{products(search:"' + spec.query.replace('"', "") + '",pageSize:15)'
        "{items{name small_image{url}}}}"
    )
    url = f"{MM_GRAPHQL_URL}?query={urllib.parse.quote(gql)}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        if resp.status != 200:
            raise RuntimeError(f"MM GraphQL HTTP {resp.status} for {spec.slug}")
        payload = json.loads(resp.read().decode("utf-8"))

    items = payload.get("data", {}).get("products", {}).get("items", [])
    qtokens = tokenize(spec.query)
    best: tuple[float, str, str] | None = None

    for item in items:
        title = (item.get("name") or "").strip()
        img_url = ((item.get("small_image") or {}).get("url") or "").strip()
        if not img_url or "placeholder" in img_url.lower():
            continue
        ntokens = tokenize(title)
        if ntokens & spec.forbid_tokens:
            continue
        if not all(ntokens & rset for rset in spec.req_sets):
            continue
        if spec.extra_check and not spec.extra_check(ntokens):
            continue
        score = len(ntokens & qtokens) * 3.0 - len(ntokens) * 0.1
        if best is None or score > best[0]:
            best = (score, title, img_url)

    if best is None:
        titles = [it.get("name") for it in items[:5]]
        raise RuntimeError(
            f"No clean MM match for {spec.slug} (query='{spec.query}', top={titles})"
        )
    return best[1], best[2]


def find_local_asset(out_dir: Path, slug: str) -> Path | None:
    for ext in ALLOWED_EXTS:
        candidate = out_dir / f"{slug}{ext}"
        if candidate.is_file() and candidate.stat().st_size > MIN_IMAGE_BYTES:
            return candidate
    return None


def download_mm_image(slug: str, img_url: str, out_dir: Path) -> Path:
    req = urllib.request.Request(img_url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=20) as resp:
        if resp.status != 200:
            raise RuntimeError(f"Image download HTTP {resp.status} for {slug}: {img_url}")
        ctype = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if not ctype.startswith("image/"):
            raise RuntimeError(f"Non-image Content-Type '{ctype}' for {slug}: {img_url}")
        data = resp.read()

    if len(data) <= MIN_IMAGE_BYTES:
        raise RuntimeError(f"Downloaded image too small ({len(data)} bytes) for {slug}")

    ext = CONTENT_TYPE_TO_EXT.get(ctype)
    if not ext:
        url_ext = Path(urllib.parse.urlparse(img_url).path).suffix.lower()
        ext = url_ext if url_ext in ALLOWED_EXTS else ".jpg"

    out_path = out_dir / f"{slug}{ext}"
    for old_ext in ALLOWED_EXTS:
        old_path = out_dir / f"{slug}{old_ext}"
        if old_path != out_path and old_path.exists():
            old_path.unlink()
    out_path.write_bytes(data)
    return out_path


def resolve_spec(spec: ProductImageSpec, out_dir: Path, dry_run: bool) -> dict[str, object]:
    if spec.source == "local":
        local_path = find_local_asset(out_dir, spec.slug)
        if local_path is None:
            if dry_run:
                return {
                    "slug": spec.slug,
                    "source": "local",
                    "matched_title": "(MISSING studio asset)",
                    "local_file": f"{spec.slug}.jpg",
                    "bytes": 0,
                }
            raise FileNotFoundError(
                f"Missing studio image in {out_dir} for local spec '{spec.slug}' "
                f"(expected {spec.slug}.png/.jpg/.webp > {MIN_IMAGE_BYTES} bytes)"
            )
        return {
            "slug": spec.slug,
            "source": "local",
            "matched_title": f"Studio packshot ({local_path.name})",
            "local_file": local_path.name,
            "bytes": local_path.stat().st_size,
        }

    title, img_url = query_mm_product(spec)
    if dry_run:
        url_ext = Path(urllib.parse.urlparse(img_url).path).suffix.lower()
        return {
            "slug": spec.slug,
            "source": "mm",
            "matched_title": title,
            "local_file": f"{spec.slug}{url_ext or '.webp'}",
            "bytes": 0,
        }

    saved = download_mm_image(spec.slug, img_url, out_dir)
    return {
        "slug": spec.slug,
        "source": "mm",
        "matched_title": title,
        "local_file": saved.name,
        "bytes": saved.stat().st_size,
    }


def apply_db_updates(
    product_slug: dict[int, str],
    category_slug_map: dict[int, str],
    slug_to_file: dict[str, str],
) -> None:
    prod_values = ",\n  ".join(
        f"({pid}, '{MEDIA_URL_PREFIX}{slug_to_file[slug]}')"
        for pid, slug in sorted(product_slug.items())
    )
    cat_values = ",\n  ".join(
        f"({cid}, '{MEDIA_URL_PREFIX}{slug_to_file[slug]}')"
        for cid, slug in sorted(category_slug_map.items())
    )

    sql = f"""
BEGIN;
CREATE TEMP TABLE _prod_img_map (id integer PRIMARY KEY, image_url text NOT NULL);
INSERT INTO _prod_img_map (id, image_url) VALUES
  {prod_values};
UPDATE product p SET image_url = m.image_url FROM _prod_img_map m WHERE p.id = m.id;

CREATE TEMP TABLE _cat_img_map (id integer PRIMARY KEY, image_url text NOT NULL);
INSERT INTO _cat_img_map (id, image_url) VALUES
  {cat_values};
UPDATE category c SET image_url = m.image_url FROM _cat_img_map m WHERE c.id = m.id;
COMMIT;
"""
    run_psql_script(sql)

    prod_verify = run_psql_query(
        """
SELECT
  COUNT(*),
  COUNT(*) FILTER (WHERE image_url LIKE '/api/media/products/%'),
  COUNT(*) FILTER (WHERE image_url LIKE '%tgdd%' OR image_url IS NULL OR btrim(image_url) = ''),
  COUNT(DISTINCT image_url)
FROM product;
"""
    ).strip()
    p_total, p_ok, p_bad, p_distinct = [int(x) for x in prod_verify.split("\t")]
    if p_total != len(product_slug) or p_ok != p_total or p_bad != 0 or p_distinct != len(SPECS):
        raise RuntimeError(
            f"Product DB verification failed: total={p_total}, ok={p_ok}, bad={p_bad}, distinct={p_distinct}"
        )

    cat_verify = run_psql_query(
        """
SELECT
  COUNT(*),
  COUNT(*) FILTER (WHERE image_url LIKE '/api/media/products/%'),
  COUNT(*) FILTER (WHERE image_url LIKE '%tgdd%' OR image_url IS NULL OR btrim(image_url) = '')
FROM category;
"""
    ).strip()
    c_total, c_ok, c_bad = [int(x) for x in cat_verify.split("\t")]
    if c_total != len(category_slug_map) or c_ok != c_total or c_bad != 0:
        raise RuntimeError(
            f"Category DB verification failed: total={c_total}, ok={c_ok}, bad={c_bad}"
        )

    print(
        f"DB UPDATED & VERIFIED: products={p_ok}/{p_total} (distinct={p_distinct}, bad={p_bad}), "
        f"categories={c_ok}/{c_total} (bad={c_bad})"
    )


def verify_gateway(gateway_base: str, files: list[str]) -> None:
    parsed = urllib.parse.urlparse(gateway_base)
    if parsed.hostname not in ("localhost", "127.0.0.1"):
        raise ValueError(
            f"Refusing --verify-gateway against non-local host '{parsed.hostname}'. Only localhost/127.0.0.1 allowed."
        )
    base = gateway_base.rstrip("/")

    def check_one(fname: str) -> tuple[str, int, str, int]:
        url = f"{base}{MEDIA_URL_PREFIX}{fname}"
        for method in ("HEAD", "GET"):
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT}, method=method)
            try:
                with urllib.request.urlopen(req, timeout=5) as resp:
                    ctype = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                    clen = int(resp.headers.get("Content-Length") or len(resp.read()))
                    return fname, resp.status, ctype, clen
            except urllib.error.HTTPError as err:
                if method == "HEAD" and err.code == 405:
                    continue
                return fname, err.code, "", 0

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(check_one, files))

    bad = [
        r for r in results
        if r[1] != 200 or not r[2].startswith("image/") or r[3] <= MIN_IMAGE_BYTES
    ]
    if bad:
        raise RuntimeError(f"Gateway verification failed for {len(bad)}/{len(files)} files: {bad[:5]}")
    print(f"GATEWAY VERIFIED ({base}): {len(results)}/{len(files)} HTTP 200 image/* (> {MIN_IMAGE_BYTES} bytes)")


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch clean local product images and update minimart_catalog.")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--dry-run", action="store_true", help="Query APIs and print audit table without writing files or DB.")
    parser.add_argument("--skip-db", action="store_true", help="Download images but skip Postgres update.")
    parser.add_argument("--verify-gateway", type=str, default="", help="Verify all served images at local gateway base URL, e.g. http://127.0.0.1:8080")
    args = parser.parse_args()

    out_dir: Path = args.output_dir.resolve()
    if not args.dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)

    products, categories = load_catalog_rows()
    product_slug, spec_counts = classify_products(products)
    category_slug_map = build_category_slug_map()
    missing_cats = [cid for cid, _ in categories if cid not in category_slug_map]
    if missing_cats:
        raise RuntimeError(f"Missing category mappings for IDs: {missing_cats}")

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        resolved = list(pool.map(lambda sp: resolve_spec(sp, out_dir, args.dry_run), SPECS))

    print(f"{'SLUG':<24} {'SRC':<6} {'SKUS':>4} {'BYTES':>8}  {'FILE':<28} {'MATCHED TITLE'}")
    print("-" * 115)
    slug_to_file: dict[str, str] = {}
    for row in resolved:
        slug = str(row["slug"])
        fname = str(row["local_file"])
        slug_to_file[slug] = fname
        print(
            f"{slug:<24} {row['source']:<6} {spec_counts[slug]:>4} {row['bytes']:>8}  "
            f"{fname:<28} {row['matched_title']}"
        )

    print(f"\nSUMMARY: {len(resolved)}/{len(SPECS)} specs resolved cleanly (total SKUs={len(product_slug)}, categories={len(category_slug_map)}).")

    if not args.dry_run and not args.skip_db:
        apply_db_updates(product_slug, category_slug_map, slug_to_file)

    if args.verify_gateway:
        if args.dry_run:
            print("Skipping --verify-gateway because --dry-run is active.")
        else:
            verify_gateway(args.verify_gateway, [slug_to_file[s.slug] for s in SPECS])

    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
