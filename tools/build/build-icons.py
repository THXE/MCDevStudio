# -*- coding: utf-8 -*-
"""应用图标资产生成。

把一张正方形源图转成 Windows 需要的多尺度 ICO 与一张大图 PNG：

    assets/icon.ico   16 / 24 / 32 / 48 / 64 / 128 / 256 七个尺度
    assets/icon.png   512×512，供文档与非 Windows 场景使用

为什么用脚本而不是手工导出：图标是多尺度二进制资产，源图随时会重做。
保留生成脚本，换图时重跑一次即可，不需要记「哪几个尺寸、用什么算法缩的」。

依赖 Pillow（仅本脚本需要，运行时不依赖 Python）：

    python tools/build-icons.py --source "D:\\path\\to\\icon.png"

默认源图 `assets/source-icon.png` 随仓库入库，因此换机器、换盘符都能直接复现。
外部出图路径不稳定（Blender 工程目录改过一次名），所以不把它当默认值。
"""

import argparse
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

# Windows 图标的常用尺度。256 是 Vista 之后的大图标尺寸，
# 16/24 用于任务栏与列表，32/48 用于资源管理器与 Alt+Tab。
ICON_SIZES = (16, 24, 32, 48, 64, 128, 256)

# 圆角半径占边长的比例。Windows 11 的应用图标是圆角矩形，
# 直角方块在任务栏里会显得生硬。
#
# 不做单一比例的原因：同一个比例在不同尺寸上的**观感**并不一致。
# 人眼对像素级曲率更敏感，16px 若按 18% 只有 2px 半径，角落仍近乎实心，
# 看着还是直角块；所以小尺寸反而要取更高比例，大尺寸才按 Windows 11 的观感走。
CORNER_RATIO_SMALL = 0.19   # ≤ 24px：16px 得 3px，圆角才看得出来
CORNER_RATIO_MEDIUM = 0.16  # ≤ 48px
CORNER_RATIO_LARGE = 0.18   # > 48px

# 圆角遮罩的超采样倍数。直接在目标尺寸上画圆角矩形，边缘会有一圈硬锯齿；
# 放大 4 倍画再缩回来，等价于 4×4 抗锯齿。
CORNER_SUPERSAMPLE = 4

# 大图尺寸：够文档引用和 HiDPI 展示，又不至于把 1920 原图直接塞进仓库。
PREVIEW_SIZE = 512

# 标题栏品牌图。界面里显示 21px，按 3 倍存 63px，
# 这样 100% / 125% / 150% / 200% 缩放下都取得到足够像素，不会拉伸发虚。
BRAND_DISPLAY_SIZE = 21
BRAND_SCALE = 3

# 脚本位于 tools/build/，仓库根在上三级。
OUTPUT_DIR = Path(__file__).resolve().parent.parent.parent / "assets"

# 源图随仓库入库，是唯一权威来源。
DEFAULT_SOURCE = OUTPUT_DIR / "source-icon.png"

# 品牌图必须落在渲染层目录内：index.html 走 file:// 加载，
# 跨到仓库根的相对路径在 file 协议下会被 CSP 的 'self' 判成外域。
BRAND_OUTPUT = Path(__file__).resolve().parent.parent.parent / "src" / "renderer" / "assets"


def LoadSource(sourcePath):
    """读入源图并统一成 RGBA。

    源图带满幅背景，不是透明底，这里不做抠图：图标按原图整体呈现，
    缩小时背景与主体一起缩放，视觉上才和源图一致。
    """
    return Image.open(sourcePath).convert("RGBA")


def ResizeTo(sourceImage, size):
    """缩到指定正方形边长。

    reducing_gap 让 Pillow 分级下采样：1920 → 16 一步缩会丢细节并产生锯齿，
    先按整数倍递减再收尾，边缘干净得多。
    """
    return sourceImage.resize((size, size), Image.LANCZOS, reducing_gap=3.0)


def CornerRadiusFor(size):
    """按尺寸取圆角半径（像素）。"""
    if size <= 24:
        ratio = CORNER_RATIO_SMALL
    elif size <= 48:
        ratio = CORNER_RATIO_MEDIUM
    else:
        ratio = CORNER_RATIO_LARGE
    return max(1, int(round(size * ratio)))


def BuildRoundedMask(size, radius):
    """生成圆角矩形蒙版（L 模式，圆角外为 0）。

    超采样绘制：直接按目标尺寸画，圆角边缘会出现一圈台阶状硬锯齿；
    放大 4 倍画完再缩回，等价于 4×4 超采样抗锯齿，边缘干净。
    """
    big = size * CORNER_SUPERSAMPLE
    mask = Image.new("L", (big, big), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, big - 1, big - 1), radius=radius * CORNER_SUPERSAMPLE, fill=255)
    return mask.resize((size, size), Image.LANCZOS)


def ApplyRoundedCorners(image, radius):
    """把圆角蒙版乘进 alpha，圆角外变透明。

    不直接改 RGB，只改 alpha：圆角外的像素保留原色，
    缩放到更小尺寸时边缘过渡不会带出黑边或白边。
    """
    rounded = image.copy()
    alpha = rounded.getchannel("A")
    rounded.putalpha(ImageChops.multiply(alpha, BuildRoundedMask(image.width, radius)))
    return rounded


def BuildIconFrame(sourceImage, size):
    """出单帧图标：缩放 → 切圆角。

    注意顺序：**先缩放再切圆角**。反过来先切圆角再缩放，
    圆角半径会跟着一起缩，小尺寸下圆角会几乎消失。
    """
    return ApplyRoundedCorners(ResizeTo(sourceImage, size), CornerRadiusFor(size))


def BuildIco(sourceImage, outputPath):
    """写多尺度 ICO。

    Pillow 的 ICO 编码器会把每个尺寸压成 PNG 帧（Vista 之后的 Windows
    格式），无需再手工拼 BMP 帧，Windows 10/11 全部尺度都能正常读。
    圆角在每帧上分别处理，各尺度半径按自身边长计算，观感才一致。
    """
    frames = [BuildIconFrame(sourceImage, size) for size in ICON_SIZES]
    frames[-1].save(
        outputPath,
        format="ICO",
        sizes=[(size, size) for size in ICON_SIZES],
        append_images=frames[:-1],
    )


def BuildPng(sourceImage, outputPath):
    BuildIconFrame(sourceImage, PREVIEW_SIZE).save(outputPath, format="PNG", optimize=True)


def BuildBrand(sourceImage, outputPath):
    """标题栏品牌小图。

    不切圆角：界面里它放在 21px 的圆角容器内（`.brand-mark` 有
    `border-radius`），再切一层会让角上出现双重圆角叠影。
    """
    size = BRAND_DISPLAY_SIZE * BRAND_SCALE
    ResizeTo(sourceImage, size).save(outputPath, format="PNG", optimize=True)
    return size


def Main():
    parser = argparse.ArgumentParser(description="生成 assets/icon.ico 与 assets/icon.png")
    parser.add_argument(
        "--source",
        default=str(DEFAULT_SOURCE),
        help="正方形源图路径（默认当前 Blender 出图）",
    )
    parser.add_argument(
        "--out",
        default=str(OUTPUT_DIR),
        help="输出目录（默认仓库根下的 assets/）",
    )
    args = parser.parse_args()

    sourcePath = Path(args.source)
    if not sourcePath.is_file():
        raise SystemExit("源图不存在：%s" % sourcePath)

    outputDir = Path(args.out)
    outputDir.mkdir(parents=True, exist_ok=True)

    sourceImage = LoadSource(sourcePath)
    width, height = sourceImage.size
    if width != height:
        raise SystemExit("源图必须是正方形，当前 %d×%d" % (width, height))

    icoPath = outputDir / "icon.ico"
    pngPath = outputDir / "icon.png"
    BuildIco(sourceImage, icoPath)
    BuildPng(sourceImage, pngPath)

    BRAND_OUTPUT.mkdir(parents=True, exist_ok=True)
    brandPath = BRAND_OUTPUT / "brand.png"
    brandSize = BuildBrand(sourceImage, brandPath)

    print("源图   %s（%d×%d）" % (sourcePath, width, height))
    print("ICO    %s（%d 个尺度：%s）" % (
        icoPath,
        len(ICON_SIZES),
        " / ".join(str(size) for size in ICON_SIZES),
    ))
    print("PNG    %s（%d×%d）" % (pngPath, PREVIEW_SIZE, PREVIEW_SIZE))
    print("品牌图 %s（%d×%d，界面显示 %dpx）" % (
        brandPath,
        brandSize,
        brandSize,
        BRAND_DISPLAY_SIZE,
    ))


if __name__ == "__main__":
    Main()
