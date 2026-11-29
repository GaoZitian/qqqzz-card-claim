#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
recognize.py — 用 captcha-ctc.onnx 识别 4 位数字验证码

复现 hongshuo-wang/local-captcha-solver 的 PP-OCRv6 CTC 推理管线：
  预处理 (ppocrv6-engine.ts BrowserPpOcrV6Preprocessor)
    -> 高 48 等比 resize; targetWidth=max(320, ceil(48*ratio)); 右侧 pad 到 targetWidth
    -> BGR 平面顺序, 归一化 x/127.5 - 1
  CTC 解码 (decodePpOcrV6Ctc) 贪心 + beam 候选池

用法:
  python3 recognize.py <验证码图片路径> [--top N] [--verbose]
    - 默认输出 JSON: {"best": "3999", "candidates": [{"code": "3999", "conf": 0.98}, ...]}
    - --top N 控制候选数 (默认 5)
    - 只输出纯数字长度 4 的候选
    - --verbose 打印预处理参数和每步概率

依赖: onnxruntime, pillow, numpy  (pip install onnxruntime pillow numpy)
模型: ocr/captcha-ctc.onnx + ocr/captcha-ctc.json (与脚本同目录)
"""
import sys
import os
import json
import argparse
import numpy as np
from PIL import Image
import onnxruntime as ort

# ---- 字符集 (从 captcha-ctc.json 读，兜底硬编码) ----
CHARSET_FALLBACK = [""] + list("0123456789") + list("abcdefghijklmnopqrstuvwxyz") + list("ABCDEFGHIJKLMNOPQRSTUVWXYZ") + ["+", "-", "*", "/", "\u00d7", "\u00f7", "=", "?"]

TARGET_H = 48
BASE_W = 320
MAX_W = 3200
# 只允许数字 0-9 作为输出（本站是纯数字验证码）
DIGITS = set("0123456789")


def load_model():
    """加载 ONNX 模型和字符集。模型与脚本同目录（ocr/）。"""
    script_dir = os.path.dirname(os.path.abspath(__file__))
    model_path = os.path.join(script_dir, "captcha-ctc.onnx")
    config_path = os.path.join(script_dir, "captcha-ctc.json")

    charset = CHARSET_FALLBACK
    image_shape = [3, TARGET_H, BASE_W]
    if os.path.exists(config_path):
        with open(config_path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        if isinstance(cfg.get("charset"), list) and len(cfg["charset"]) >= 2:
            charset = cfg["charset"]
        if isinstance(cfg.get("imageShape"), list) and len(cfg["imageShape"]) == 3:
            image_shape = cfg["imageShape"]

    sess = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
    return sess, charset, image_shape


def preprocess(img_path, image_shape):
    """
    复现 BrowserPpOcrV6Preprocessor.prepare():
      1. 读图 -> RGBA
      2. ratio = w/h; targetWidth = min(3200, max(320, trunc(48*ratio)))
      3. resizedWidth = min(targetWidth, ceil(48*ratio))
      4. LANCZOS resize 到 (resizedWidth, 48)
      5. 白底合成（alpha 混合到白）
      6. pad 到 targetWidth（pad 区=0，即中灰）
      7. BGR 平面顺序, 每通道 x/127.5 - 1
    """
    target_h = int(image_shape[1])
    base_w = int(image_shape[2])

    im = Image.open(img_path).convert("RGBA")
    w, h = im.size
    ratio = w / h
    target_width = min(MAX_W, max(base_w, int(target_h * ratio)))
    resized_width = min(target_width, int(np.ceil(target_h * ratio)))

    im = im.resize((resized_width, target_h), Image.LANCZOS)
    rgba = np.array(im).astype(np.float32)

    # alpha 合成到白底 (255)
    alpha = rgba[..., 3:4] / 255.0
    inv = 1 - alpha
    r = rgba[..., 0:1] * alpha + 255 * inv
    g = rgba[..., 1:2] * alpha + 255 * inv
    b = rgba[..., 2:3] * alpha + 255 * inv

    # pad 到 target_width，pad 区保持 0 (中灰)
    pB = np.zeros((target_h, target_width), dtype=np.float32)
    pG = np.zeros((target_h, target_width), dtype=np.float32)
    pR = np.zeros((target_h, target_width), dtype=np.float32)
    pB[:, :resized_width] = (b[..., 0] / 127.5 - 1.0)
    pG[:, :resized_width] = (g[..., 0] / 127.5 - 1.0)
    pR[:, :resized_width] = (r[..., 0] / 127.5 - 1.0)

    tensor = np.stack([pB, pG, pR], axis=0)[None, :, :, :]
    return tensor, target_width, resized_width, ratio


def ctc_greedy(probs, charset, allowed=DIGITS):
    """CTC 贪心解码 (decodePpOcrV6Ctc): 每步 argmax，blank=0 重置，重复跳过。"""
    candidates = [0] + [i for i in range(1, len(charset)) if charset[i] in allowed]
    prev = 0
    chars = []
    T, C = probs.shape
    for t in range(T):
        sel = candidates[0]
        p = probs[t, sel]
        for c in candidates[1:]:
            if probs[t, c] > p:
                sel = c
                p = probs[t, c]
        if sel == 0:
            prev = 0
        elif sel == prev:
            pass
        else:
            chars.append(charset[sel])
            prev = sel
    return "".join(chars)


def ctc_beam(probs, charset, allowed=DIGITS, beam=200, top=5):
    """
    CTC beam search 候选池。
    每个 time step 保留 top-k 候选类 (含 blank) + 已有路径，剪枝到 beam 条。
    返回按概率排序的 (text, logprob) 列表，过滤长度 4 纯数字。
    """
    candidates = [0] + [i for i in range(1, len(charset)) if charset[i] in allowed]
    T, C = probs.shape
    # 每个 time step 只考虑 top 候选类（加速）
    k = min(8, len(candidates))
    beams = {("", 0): 0.0}  # (text, prev_char) -> logprob
    for t in range(T):
        row = probs[t]
        # 取概率最高的 k 个候选类（含 blank）
        top_classes = sorted(candidates, key=lambda c: -row[c])[:k]
        new_beams = {}
        for (text, prev), sc in beams.items():
            for c in top_classes:
                p = float(row[c])
                if p <= 0:
                    continue
                if c == 0:
                    nk = (text, 0)
                elif c == prev:
                    nk = (text, prev)
                else:
                    nk = (text + charset[c], c)
                nsc = sc + p
                if nk not in new_beams or nsc > new_beams[nk]:
                    new_beams[nk] = nsc
        # 剪枝到 beam 条
        beams = dict(sorted(new_beams.items(), key=lambda kv: -kv[1])[:beam])
    # 过滤长度 4 纯数字
    results = [(text, sc) for (text, _), sc in beams.items() if len(text) == 4]
    results.sort(key=lambda x: -x[1])
    return results[:top]


def main():
    parser = argparse.ArgumentParser(description="识别 4 位数字验证码")
    parser.add_argument("image", help="验证码图片路径")
    parser.add_argument("--top", type=int, default=5, help="候选数量 (默认 5)")
    parser.add_argument("--verbose", action="store_true", help="打印调试信息")
    args = parser.parse_args()

    if not os.path.exists(args.image):
        print(json.dumps({"error": f"图片不存在: {args.image}"}, ensure_ascii=False))
        sys.exit(1)

    sess, charset, image_shape = load_model()
    tensor, target_width, resized_width, ratio = preprocess(args.image, image_shape)

    if args.verbose:
        print(f"[preprocess] ratio={ratio:.4f} targetWidth={target_width} resizedWidth={resized_width} "
              f"shape={tensor.shape} charset_len={len(charset)}", file=sys.stderr)

    out = sess.run(None, {"x": tensor.astype(np.float32)})[0]
    probs = out[0]  # (time, classes)

    if args.verbose:
        print(f"[infer] output shape={out.shape} time={probs.shape[0]} classes={probs.shape[1]}", file=sys.stderr)

    best = ctc_greedy(probs, charset)
    candidates = ctc_beam(probs, charset, beam=200, top=max(args.top, 1))

    result = {
        "best": best,
        "candidates": [
            {"code": text, "conf": round(sc / probs.shape[0], 4)}
            for text, sc in candidates
        ],
    }
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
