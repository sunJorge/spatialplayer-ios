/**
 * Cand-B2 12.5 deg Micro-6DoF Envelope, Kooima Off-Axis Projection & Schema Normalization.
 * Convention: pose_convention = "viewer_plus_z_closer_opengl_rh"
 *   +dx right, +dy up, +dz closer -> camera.position.set(vx, vy, -vz), zw = max(0.12, z_win_m - vz).
 */

export function finiteOr(val, fallback) {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

export function positiveFiniteOr(val, fallback) {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback;
}

export function clampNum(val, minV, maxV) {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : 0;
  const clamped = Math.max(minV, Math.min(maxV, n));
  return clamped === 0 ? 0 : clamped;
}

function optionalClampedNum(val, minV, maxV) {
  if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'object') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return clampNum(n, minV, maxV);
}

function sanitizeHdrStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p02_lin = optionalClampedNum(raw.p02_lin, 0.0, 1.0);
  const p50_lin = optionalClampedNum(raw.p50_lin, 0.03, 0.55);
  const p96_lin = optionalClampedNum(raw.p96_lin, 0.25, 1.80);
  const p99_lin = optionalClampedNum(raw.p99_lin, 0.25, 4.0);
  const max_cll_nits = optionalClampedNum(raw.max_cll_nits, 0.0, 10000.0);
  const max_fall_nits = optionalClampedNum(raw.max_fall_nits, 0.0, 10000.0);
  const dark_frame_frac = optionalClampedNum(raw.dark_frame_frac, 0.0, 1.0);
  const recommended_knee = optionalClampedNum(raw.recommended_knee, 0.20, 1.80);
  const schemaStr = typeof raw.schema === 'string' && raw.schema.trim() ? raw.schema.trim() : null;
  const hasAny = [
    p02_lin, p50_lin, p96_lin, p99_lin, max_cll_nits, max_fall_nits, dark_frame_frac, recommended_knee,
  ].some((v) => v !== null);
  if (!hasAny) return null;
  return {
    schema: schemaStr || 'hdr_stats/1',
    p02_lin,
    p50_lin,
    p96_lin,
    p99_lin,
    max_cll_nits,
    max_fall_nits,
    dark_frame_frac,
    recommended_knee,
  };
}

function normalizeCanonicalShotType(rawShotType, rawFramingKind = null) {
  const st = typeof rawShotType === 'string' ? rawShotType.trim().toLowerCase() : '';
  if (st === 'full_body' || st === 'fullbody' || st === 'full') return 'full_body';
  if (st === 'half_body' || st === 'halfbody' || st === 'medium_body' || st === 'medium' || st === 'waist_up') return 'half_body';
  if (st === 'closeup' || st === 'close_up' || st === 'portrait_closeup' || st === 'headshot' || st === 'bust') return 'closeup';
  if (st === 'wide_scene' || st === 'wide' || st === 'scenery') return 'wide_scene';
  const fk = typeof rawFramingKind === 'string' ? rawFramingKind.trim().toLowerCase() : '';
  if (fk === 'full_body') return 'full_body';
  if (fk === 'medium_body' || fk === 'half_body') return 'half_body';
  if (fk === 'portrait_closeup' || fk === 'closeup') return 'closeup';
  if (fk === 'wide_scene') return 'wide_scene';
  return null;
}

function sanitizeRealScaleOptics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let subject_bbox_norm = null;
  if (Array.isArray(raw.subject_bbox_norm) && raw.subject_bbox_norm.length === 4) {
    const nums = raw.subject_bbox_norm.map((v) => optionalClampedNum(v, 0.0, 1.0));
    if (nums.every((v) => v !== null) && nums[2] >= nums[0] && nums[3] >= nums[1]) {
      subject_bbox_norm = nums;
    }
  }
  const framing_kind = typeof raw.framing_kind === 'string' && raw.framing_kind.trim()
    ? raw.framing_kind.trim()
    : null;
  const shot_type = normalizeCanonicalShotType(raw.shot_type, framing_kind);
  const camera_pitch_deg = optionalClampedNum(raw.camera_pitch_deg, -45.0, 45.0);
  const ankle_taper_ratio = optionalClampedNum(raw.ankle_taper_ratio, 0.02, 2.0);
  const subject_height_fraction = optionalClampedNum(raw.subject_height_fraction, 0.0, 1.0);
  const subject_front_offset_m = optionalClampedNum(raw.subject_front_offset_m, 0.04, 0.55);
  const subject_close_up_limit_m = optionalClampedNum(raw.subject_close_up_limit_m, 0.24, 0.95);
  const recommended_window_dist_m = optionalClampedNum(raw.recommended_window_dist_m, 1.05, 2.00);
  const recommended_window_scale = optionalClampedNum(raw.recommended_window_scale, 0.72, 1.25);
  const source_fov_y_deg = optionalClampedNum(raw.source_fov_y_deg, 15.0, 120.0);
  const estimated_subject_height_m = optionalClampedNum(raw.estimated_subject_height_m, 0.30, 2.40);
  const target_frame_height_m = optionalClampedNum(raw.target_frame_height_m, 0.45, 2.40);
  const recommended_depth_m = optionalClampedNum(raw.recommended_depth_m, 0.80, 2.50);
  const schemaStr = typeof raw.schema === 'string' && raw.schema.trim() ? raw.schema.trim() : null;
  const hasAny = Boolean(
    framing_kind
    || shot_type
    || camera_pitch_deg !== null
    || subject_bbox_norm
    || subject_height_fraction !== null
    || subject_front_offset_m !== null
    || subject_close_up_limit_m !== null
    || recommended_window_dist_m !== null
    || recommended_window_scale !== null
    || source_fov_y_deg !== null
    || estimated_subject_height_m !== null
    || target_frame_height_m !== null
  );
  if (!hasAny) return null;
  return {
    schema: schemaStr || 'real_scale_optics/1',
    framing_kind,
    shot_type,
    camera_pitch_deg,
    ankle_taper_ratio,
    subject_bbox_norm,
    subject_height_fraction,
    subject_front_offset_m,
    subject_close_up_limit_m,
    recommended_window_dist_m,
    recommended_window_scale,
    source_fov_y_deg,
    estimated_subject_height_m,
    target_frame_height_m,
    recommended_depth_m,
  };
}

function sanitizeSceneLighting(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parseVec3 = (arr, lo, hi) => {
    if (!Array.isArray(arr) || arr.length < 3) return null;
    const out = [0, 1, 2].map((i) => optionalClampedNum(arr[i], lo, hi));
    return out.every((v) => v !== null) ? out : null;
  };
  const mean_rgb_lin = parseVec3(raw.mean_rgb_lin, 0.0, 2.0);
  const fg_mean_rgb_lin = parseVec3(raw.fg_mean_rgb_lin, 0.0, 2.0);
  const tint_rgb = parseVec3(raw.tint_rgb, 0.5, 1.8);
  const key_light_dir = parseVec3(raw.key_light_dir, -1.0, 1.0);
  const subject_key_light_dir = parseVec3(raw.subject_key_light_dir, -1.0, 1.0) || key_light_dir;
  const mean_luma_lin = optionalClampedNum(raw.mean_luma_lin, 0.005, 2.0);
  const fg_mean_luma_lin = optionalClampedNum(raw.fg_mean_luma_lin, 0.005, 2.0);
  const color_temp_k = optionalClampedNum(raw.color_temp_k, 2200.0, 12000.0);
  const saturation = optionalClampedNum(raw.saturation, 0.0, 1.0);
  const contrast_ratio = optionalClampedNum(raw.contrast_ratio, 1.0, 20.0);
  const hasAny = Boolean(
    mean_rgb_lin
    || fg_mean_rgb_lin
    || tint_rgb
    || key_light_dir
    || subject_key_light_dir
    || mean_luma_lin !== null
    || color_temp_k !== null
  );
  if (!hasAny) return null;
  return {
    schema: typeof raw.schema === 'string' && raw.schema.trim() ? raw.schema.trim() : 'scene_lighting/1',
    mean_rgb_lin,
    fg_mean_rgb_lin,
    tint_rgb,
    key_light_dir,
    subject_key_light_dir,
    mean_luma_lin,
    fg_mean_luma_lin,
    color_temp_k,
    saturation,
    contrast_ratio,
    daylight: typeof raw.daylight === 'boolean' ? raw.daylight : (mean_luma_lin === null ? true : mean_luma_lin >= 0.14),
  };
}

function sanitizeAudioLoudness(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const target_i_lufs = optionalClampedNum(raw.target_i_lufs, -36.0, -5.0);
  const input_i_lufs = optionalClampedNum(raw.input_i_lufs, -70.0, 6.0);
  const output_i_lufs = optionalClampedNum(raw.output_i_lufs, -70.0, 6.0);
  const output_tp_dbtp = optionalClampedNum(raw.output_tp_dbtp, -70.0, 6.0);
  const bitrate_kbps = optionalClampedNum(raw.bitrate_kbps, 64, 512);
  if (target_i_lufs === null && output_i_lufs === null) return null;
  return {
    schema: typeof raw.schema === 'string' && raw.schema.trim() ? raw.schema.trim() : 'audio_loudness/1',
    target_i_lufs,
    input_i_lufs,
    output_i_lufs,
    output_tp_dbtp,
    bitrate_kbps,
    sample_rate_hz: optionalClampedNum(raw.sample_rate_hz, 8000, 96000) || 48000,
    denoise_applied: Boolean(raw.denoise_applied),
  };
}

function sanitizeDialogueDucking(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const step_sec = optionalClampedNum(raw.step_sec, 0.05, 5.0);
  const env = Array.isArray(raw.envelope)
    ? raw.envelope.slice(0, 8192).map((v) => clampNum(Number(v) || 0, 0.0, 1.0))
    : null;
  const segs = Array.isArray(raw.segments)
    ? raw.segments
        .slice(0, 1024)
        .filter((s) => Array.isArray(s) && s.length >= 2 && Number.isFinite(Number(s[0])) && Number.isFinite(Number(s[1])))
        .map((s) => [Math.max(0, Number(s[0])), Math.max(0, Number(s[1])), clampNum(Number(s[2] ?? 1.0), 0.0, 1.0)])
    : null;
  if ((!env || env.length === 0) && (!segs || segs.length === 0)) return null;
  return {
    schema: typeof raw.schema === 'string' && raw.schema.trim() ? raw.schema.trim() : 'dialogue_ducking/1',
    step_sec: step_sec || 0.25,
    speech_ratio: optionalClampedNum(raw.speech_ratio, 0.0, 1.0) ?? 0.0,
    duck_gain_speech: optionalClampedNum(raw.duck_gain_speech, 0.05, 0.85) ?? 0.26,
    duck_gain_idle: optionalClampedNum(raw.duck_gain_idle, 0.20, 1.0) ?? 0.68,
    envelope: env || [],
    segments: segs || [],
  };
}

export function resolveCooptHdrSeed(meta) {
  const raw = meta?.hdr_stats;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { sceneHi: 0.95, sceneMid: 0.22, seeded: false };
  }
  const p96 = optionalClampedNum(raw.p96_lin, 0.25, 1.80);
  const p50 = optionalClampedNum(raw.p50_lin, 0.03, 0.55);
  const sceneMid = p50 !== null ? p50 : 0.22;
  let sceneHi = p96 !== null ? p96 : 0.95;
  if (sceneHi < sceneMid) {
    sceneHi = clampNum(sceneMid, 0.25, 1.80);
  }
  return {
    sceneHi,
    sceneMid,
    seeded: p96 !== null || p50 !== null,
  };
}

export function resolveCooptOpticsDefaults(meta) {
  const clean = sanitizeRealScaleOptics(meta?.real_scale_optics);
  if (!clean) {
    return {
      hasRealScaleOptics: false,
      framingKind: null,
      subjectFrontOffsetM: null,
      subjectCloseUpLimitM: null,
      recommendedWindowDistM: null,
      recommendedWindowScale: null,
      sourceFovYDeg: null,
    };
  }
  return {
    hasRealScaleOptics: true,
    framingKind: clean.framing_kind,
    subjectFrontOffsetM: clean.subject_front_offset_m,
    subjectCloseUpLimitM: clean.subject_close_up_limit_m,
    recommendedWindowDistM: clean.recommended_window_dist_m,
    recommendedWindowScale: clean.recommended_window_scale,
    sourceFovYDeg: clean.source_fov_y_deg,
  };
}

export function tanhSoftLimit(val, knee, cap) {
  const s = Math.sign(val);
  const a = Math.abs(val);
  if (a <= knee) return val;
  const span = Math.max(cap - knee, 1e-4);
  return s * (knee + span * Math.tanh((a - knee) / span));
}

export function normalizeMetadata(rawMeta, clipIdFallback = 'unknown') {
  if (!rawMeta || typeof rawMeta !== 'object') {
    throw new Error('Metadata must be a JSON object');
  }
  const schema = rawMeta.schema;
  if (schema !== 'micro6dof_mv/1' && schema !== 'micro6dof_mv/2' && schema !== 'g4d_l2_ldi3_v2') {
    throw new Error(`Unsupported metadata schema: ${String(schema)}`);
  }

  const src = rawMeta.source ?? {};
  const media = rawMeta.media ?? {};
  const srcW = positiveFiniteOr(rawMeta.src_width ?? src.width, 576);
  const srcH = positiveFiniteOr(rawMeta.src_height ?? src.height, 1024);
  const fps = positiveFiniteOr(rawMeta.fps ?? src.fps, 16.0);
  const numFrames = positiveFiniteOr(rawMeta.num_frames ?? src.num_frames, 48);

  const cam = rawMeta.camera ?? {};
  const rawIntr = rawMeta.intrinsics ?? {};
  const intrinsics = {
    fx: positiveFiniteOr(rawIntr.fx ?? cam.fx, srcW),
    fy: positiveFiniteOr(rawIntr.fy ?? cam.fy, srcW),
    cx: finiteOr(rawIntr.cx ?? cam.cx, srcW * 0.5),
    cy: finiteOr(rawIntr.cy ?? cam.cy, srcH * 0.5),
  };

  const rawBox = rawMeta.box ?? {};
  const rawLimits = rawMeta.pose_limits ?? {};
  const zFg = positiveFiniteOr(rawBox.z_fg_m ?? cam.z_fg_m, 0.7158);
  const coneDeg = positiveFiniteOr(rawBox.cone_half_angle_deg ?? rawLimits.cone_half_angle_deg, 12.5);
  const kneeFrac = positiveFiniteOr(rawBox.knee_frac ?? rawLimits.knee_frac, 0.833);
  const gComputed = Math.min(1.0, (zFg * Math.tan((coneDeg * Math.PI) / 180.0)) / 0.30);
  const g = positiveFiniteOr(rawBox.g ?? rawLimits.g, gComputed);

  const box = {
    z_fg_m: zFg,
    z_bg_m: positiveFiniteOr(rawBox.z_bg_m ?? cam.z_bg_m, zFg * 1.72),
    z_pivot_m: finiteOr(rawBox.z_pivot_m, zFg),
    z_near_m: finiteOr(rawBox.z_near_m, 0.50),
    g,
    r_xy_virt_m: finiteOr(rawBox.r_xy_virt_m, g * 0.30),
    r_z_pos_m: finiteOr(rawBox.r_z_pos_m, Math.min(0.30, 0.32 * zFg)),
    r_z_neg_m: finiteOr(rawBox.r_z_neg_m, Math.min(0.30, 0.28 * zFg)),
    cone_half_angle_deg: coneDeg,
    knee_frac: kneeFrac,
    disable_soft_degrade_blur: rawBox.disable_soft_degrade_blur ?? rawLimits.disable_soft_degrade_blur ?? true,
  };

  const poseLimits = {
    max_dx_m: finiteOr(rawLimits.max_dx_m, 0.30),
    max_dy_m: finiteOr(rawLimits.max_dy_m, 0.30),
    max_dz_m: finiteOr(rawLimits.max_dz_m, 0.30),
  };

  const rawWin = rawMeta.window ?? {};
  const rawCropX0 = finiteOr(rawWin.crop_x0, 0);
  const rawCropY0 = finiteOr(rawWin.crop_y0, 0);
  const rawCropX1 = finiteOr(rawWin.crop_x1, srcW);
  const rawCropY1 = finiteOr(rawWin.crop_y1, srcH);
  const validCropX = rawCropX0 >= 0 && rawCropX1 > rawCropX0 && rawCropX1 <= srcW;
  const validCropY = rawCropY0 >= 0 && rawCropY1 > rawCropY0 && rawCropY1 <= srcH;
  const cropX0 = validCropX ? rawCropX0 : 0;
  const cropX1 = validCropX ? rawCropX1 : srcW;
  const cropY0 = validCropY ? rawCropY0 : 0;
  const cropY1 = validCropY ? rawCropY1 : srcH;
  const winW = Math.max(1, finiteOr(rawWin.win_width, cropX1 - cropX0));
  const winH = Math.max(1, finiteOr(rawWin.win_height, cropY1 - cropY0));
  const zWin = positiveFiniteOr(rawWin.z_win_m ?? cam.z_win_m ?? rawWin.distance_m, zFg);

  const winSpec = {
    zWin,
    x0: cropX0,
    x1: cropX1,
    y0: cropY0,
    y1: cropY1,
    winW,
    winH,
    normX: cropX0 / srcW,
    normY: cropY0 / srcH,
    normW: winW / srcW,
    normH: winH / srcH,
    insetLeft: cropX0 / srcW,
    insetRight: Math.max(0, srcW - cropX1) / srcW,
    insetTop: cropY0 / srcH,
    insetBottom: Math.max(0, srcH - cropY1) / srcH,
  };

  const rawVw = rawMeta.vision_window ?? {};
  const envColor = Array.isArray(rawVw.env_color) && rawVw.env_color.length === 3
    ? rawVw.env_color.map((c) => finiteOr(c, 5 / 255))
    : [5 / 255, 5 / 255, 7 / 255];

  const rawVwWindowScale = rawVw.window_scale ?? rawWin.window_scale;
  const rawVwLongEdgeDeg = rawVw.long_edge_deg ?? rawWin.long_edge_deg;
  const visionWindow = {
    screen_dist_m: positiveFiniteOr(rawVw.screen_dist_m, 1.30),
    window_dist_m: positiveFiniteOr(rawVw.window_dist_m, 1.20),
    window_scale: Number.isFinite(Number(rawVwWindowScale)) && Number(rawVwWindowScale) > 0
      ? clampNum(Number(rawVwWindowScale), 0.60, 2.00)
      : 1.0,
    long_edge_deg: Number.isFinite(Number(rawVwLongEdgeDeg)) && Number(rawVwLongEdgeDeg) > 0
      ? clampNum(Number(rawVwLongEdgeDeg), 20.0, 88.0)
      : null,
    corner_radius_ratio: finiteOr(rawVw.corner_radius_ratio ?? rawWin.corner_radius_ratio, 0.04),
    feather_window_ratio: finiteOr(
      rawVw.feather_window_ratio ?? rawWin.feather_ratio ?? rawWin.vr180_feather_frac,
      0.03
    ),
    glow_outward_ratio: finiteOr(rawVw.glow_outward_ratio, 0.08),
    glow_intensity: finiteOr(rawVw.glow_intensity, 0.18),
    env_color: envColor,
    mode: rawVw.mode ?? 'B2_125deg',
  };

  const videoFile = rawMeta.video_file ?? media.primary ?? rawMeta.pipeline?.payload ?? 'spatial_micro6dof.mp4';

  // Derive natural L0 background metric depth restoration ratio when far_depth_max_ratio compressed the background
  const pp = rawMeta.extra?.parallax_proof ?? {};
  const zBgRaw = positiveFiniteOr(pp.z_bg_median_raw_m, 0);
  const zBgComp = positiveFiniteOr(pp.z_bg_median_comp_m, 0);
  let bgDepthRestore = 1.0;
  if (zBgRaw > zBgComp + 0.03 && zBgComp > zFg + 0.05) {
    bgDepthRestore = clampNum((zBgRaw - zFg) / (zBgComp - zFg), 1.0, 1.65);
  } else if (positiveFiniteOr(rawWin.far_depth_max_ratio, 1.0) > 1.15) {
    bgDepthRestore = clampNum(1.0 + (rawWin.far_depth_max_ratio - 1.0) * 0.55, 1.0, 1.50);
  }

  return {
    schema,
    route: rawMeta.route ?? rawMeta.pipeline?.route ?? 'cand_b2_ldv',
    codec: rawMeta.codec ?? media.codec ?? 'h264',
    clip_id: rawMeta.clip_id ?? rawMeta.id ?? clipIdFallback,
    video_file: videoFile,
    mobile_video_file: rawMeta.mobile_video_file ?? media.mobile_60fps ?? null,
    mobile_video_url: rawMeta.mobile_video_url ?? null,
    hdr_video_file: rawMeta.hdr_video_file ?? media.hdr_10bit ?? rawMeta.hdr?.file ?? null,
    hdr_video_url: rawMeta.hdr_video_url ?? rawMeta.hdr?.url ?? null,
    hdr: rawMeta.hdr ?? null,
    bullet_time: rawMeta.bullet_time ?? null,
    immersive_clip_id: rawMeta.immersive_clip_id ?? null,
    media_clip_id: rawMeta.media_clip_id ?? null,
    layout: rawMeta.layout ?? media.layout ?? 'ldi3_4k_native',
    decode_12bit: rawMeta.decode_12bit ?? true,
    inv_depth_scale_m: finiteOr(rawMeta.inv_depth_scale_m, 0.30),
    max_depth_m: finiteOr(rawMeta.max_depth_m, 50.0),
    src_width: srcW,
    src_height: srcH,
    video_width: finiteOr(rawMeta.video_width ?? media.width, srcW * 2),
    video_height: finiteOr(rawMeta.video_height ?? media.height, srcH * 2),
    fps,
    num_frames: numFrames,
    has_audio: Boolean(rawMeta.has_audio ?? src.has_audio),
    has_layer2: rawMeta.has_layer2 === true,
    mesh_grid_w: rawMeta.mesh_grid_w ?? (srcW >= srcH ? 160 : 90),
    mesh_grid_h: rawMeta.mesh_grid_h ?? (srcW >= srcH ? 90 : 160),
    fg_mesh_grid_w: positiveFiniteOr(rawMeta.fg_mesh_grid_w, 0) || null,
    fg_mesh_grid_h: positiveFiniteOr(rawMeta.fg_mesh_grid_h, 0) || null,
    sculpted_l1_depth: Boolean(rawMeta.extra?.sculpted_l1_depth?.enabled),
    intrinsics,
    box,
    pose_limits: poseLimits,
    winSpec,
    vision_window: visionWindow,
    bg_depth_restore: +bgDepthRestore.toFixed(4),
    // 'metric_v1' assets carry true subject/background depth ratios (Stage 4 MoGe-2 metric base, 2026-12-09);
    // the renderer then skips the background re-expansion that compensated the legacy fixed-range depth.
    depth_mode: typeof rawMeta.depth_mode === 'string' ? rawMeta.depth_mode : 'legacy',
    layer_rects: rawMeta.layer_rects,
    shots: Array.isArray(rawMeta.shots) ? rawMeta.shots : null,
    renditions: Array.isArray(rawMeta.renditions) ? rawMeta.renditions : null,
    hdr_stats: sanitizeHdrStats(rawMeta.hdr_stats),
    scene_lighting: sanitizeSceneLighting(
      rawMeta.scene_lighting || (Array.isArray(rawMeta.subject_key_light_dir) ? { subject_key_light_dir: rawMeta.subject_key_light_dir } : null)
    ),
    real_scale_optics: sanitizeRealScaleOptics(
      rawMeta.real_scale_optics || (rawMeta.shot_type || rawMeta.camera_pitch_deg !== undefined
        ? { shot_type: rawMeta.shot_type, camera_pitch_deg: rawMeta.camera_pitch_deg }
        : null)
    ),
    shot_type: normalizeCanonicalShotType(
      rawMeta.shot_type ?? rawMeta.real_scale_optics?.shot_type,
      rawMeta.real_scale_optics?.framing_kind
    ),
    camera_pitch_deg: optionalClampedNum(
      rawMeta.camera_pitch_deg ?? rawMeta.real_scale_optics?.camera_pitch_deg,
      -45.0,
      45.0
    ),
    subject_key_light_dir: sanitizeSceneLighting(
      rawMeta.scene_lighting || (Array.isArray(rawMeta.subject_key_light_dir) ? { subject_key_light_dir: rawMeta.subject_key_light_dir } : null)
    )?.subject_key_light_dir || null,
    audio_loudness: sanitizeAudioLoudness(rawMeta.audio_loudness),
    dialogue_ducking: sanitizeDialogueDucking(rawMeta.dialogue_ducking),
  };
}

/**
 * Resolves the active per-shot geometry & safe-range metadata at playback time `tSec` (if `meta.shots[]` is present).
 * Falls back cleanly to clip-global `box` / `camera` metadata for `micro6dof_mv/1` clips.
 */
export function resolveShotAtTime(meta, tSec) {
  if (!meta || !Array.isArray(meta.shots) || meta.shots.length === 0) {
    return null;
  }
  const t = Number.isFinite(tSec) ? Math.max(0, tSec) : 0;
  for (let i = 0; i < meta.shots.length; i++) {
    const sh = meta.shots[i];
    if (!sh) continue;
    const t0 = Number(sh.t0 ?? sh.start_sec ?? 0);
    const t1 = Number(sh.t1 ?? sh.end_sec ?? Infinity);
    if (t >= t0 && (t < t1 || i === meta.shots.length - 1)) {
      return sh;
    }
  }
  return meta.shots[meta.shots.length - 1] || null;
}

function smootherstep01(x) {
  const t = clampNum(x, 0.0, 1.0);
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

/**
 * Computes Apple Vision smooth 3-zone viewing-angle comfort envelope for the floating spatial window:
 *   - Zone 1 (0..coneDeg): Pure rigid 1:1 3D micro-6DoF (`reliefAtten = 1.0`, `outOfConeLevel = 0.0`)
 *   - Zone 2 (coneDeg..softOutDeg): Smoothly relaxes 3D relief onto the window aperture plane (`z -> zPortal`),
 *     mathematically eliminating oblique affine face shear/warping (`shear * 0 = 0`), while gently rising
 *     `outOfConeLevel` for subtle directional sweet-spot guidance.
 *   - Zone 3 (softOutDeg..75deg / behind): Crisp undistorted planar floating cinema screen with gentle
 *     Vision frosted-glass privacy tint (zero distorted character geometry!).
 */
export function computeViewingEnvelope(
  hx,
  hy,
  hz,
  winDistM,
  {
    coneDeg = 16.5,
    softOutDeg = 35.0,
    internalConeDeg = 5.5,
    internalSoftOutDeg = 14.5,
    maxFadeDeg = 72.0,
    minDzM = 0.14,
    gazeAngleDeg = null,
    parallaxRefDzM = null,
  } = {},
  out = null
) {
  const dz = (Number.isFinite(hz) ? hz : 0) + Math.max(0.2, Number.isFinite(winDistM) ? winDistM : 1.20);
  const dx = Number.isFinite(hx) ? hx : 0;
  const dy = Number.isFinite(hy) ? hy : 0;
  const rXy = Math.hypot(dx, dy);
  const isBehind = dz <= 0.03;
  const rawAngleRad = isBehind ? Math.PI * 0.5 : Math.atan2(rXy, Math.max(0.03, dz));
  const rawAngleDeg = (rawAngleRad * 180.0) / Math.PI;

  // Only relax raw geometric angle for tiny lateral eye-aim shifts during genuine ultra-close macro inspection
  // (e.g. leaning 6cm from a single eye shifted 8cm laterally while looking straight ahead).
  // Never under-report oblique incidence angles at normal/mid close-up distances (e.g. X=0.32m, dz=0.43m, yaw=0° -> 36.6°!).
  let viewAngleDeg = rawAngleDeg;
  if (!isBehind && Number.isFinite(parallaxRefDzM) && parallaxRefDzM > 0.05) {
    const macroAimW = smootherstep01((0.28 - dz) / 0.14) * smootherstep01((0.55 - rXy) / 0.15);
    if (macroAimW > 0.0001) {
      const refDz = Math.max(dz, parallaxRefDzM);
      const refLateralDeg = (Math.atan2(rXy, refDz) * 180.0) / Math.PI;
      const gazeEff = Number.isFinite(gazeAngleDeg) ? Math.max(0.0, gazeAngleDeg) : refLateralDeg;
      const macroAngleDeg = Math.min(rawAngleDeg, Math.max(refLateralDeg, gazeEff));
      viewAngleDeg = rawAngleDeg * (1.0 - macroAimW) + macroAngleDeg * macroAimW;
    }
  }
  const horizAngleDeg = isBehind ? (dx >= 0 ? 90.0 : -90.0) : (Math.atan2(dx, Math.max(0.03, dz)) * 180.0) / Math.PI;
  const vertAngleDeg = isBehind ? (dy >= 0 ? 90.0 : -90.0) : (Math.atan2(dy, Math.max(0.03, dz)) * 180.0) / Math.PI;
  // Asymmetric vertical obliqueness indicator (0 inside +-10 deg; rises smoothly to 1 by 28 deg).
  // Human eyes have horizontal IPD only; steep vertical pitch angles expose 2.5D L1 depth sheets as paper cutouts.
  const vertObliqueLevel = isBehind ? 1.0 : smootherstep01((Math.abs(vertAngleDeg) - 10.0) / 18.0);

  const isTooClose = !isBehind && dz < minDzM;
  const closeFrac = isTooClose ? smootherstep01((minDzM - dz) / 0.16) : 0.0;

  const angleSpan = Math.max(4.0, softOutDeg - coneDeg);
  const angleOver = smootherstep01((viewAngleDeg - coneDeg) / angleSpan);
  const intSpan = Math.max(3.0, internalSoftOutDeg - internalConeDeg);
  const intOver = smootherstep01((viewAngleDeg - internalConeDeg) / intSpan);
  const farOver = smootherstep01((viewAngleDeg - (coneDeg + 5.0)) / Math.max(10.0, maxFadeDeg - (coneDeg + 5.0)));

  // Smooth relief relaxation:
  // - `internalReliefAtten`: relaxes intra-layer surface depth (face/chin/shoulder slopes) early (5.5..14.5 deg)
  //   so oblique viewing NEVER produces snake-chin, bloated cheeks, or fat stretched shoulders.
  // - `reliefAtten`: preserves genuine L1-over-L0 inter-layer parallax inside `coneDeg`, then settles smoothly
  //   onto the portal glass plane (`z -> zPortal`) across `coneDeg..softOutDeg`.
  const reliefAtten = isBehind ? 0.0 : (1.0 - angleOver) * (1.0 - 0.45 * closeFrac);
  const internalReliefAtten = isBehind ? 0.0 : (1.0 - intOver) * (1.0 - 0.30 * closeFrac);
  const outOfConeLevel = isBehind ? 1.0 : Math.max(angleOver, closeFrac * 0.75);
  const edgeFrost = isBehind ? 0.55 : clampNum(farOver * 0.36 + closeFrac * 0.14, 0.0, 0.48);

  // Unit direction vector pointing FROM viewer back TOWARD the sweet spot (center of window)
  const dirX = rXy > 1e-4 ? -dx / rXy : 0.0;
  const dirY = rXy > 1e-4 ? -dy / rXy : 0.0;

  const res = out || {};
  res.viewAngleDeg = +viewAngleDeg.toFixed(2);
  res.horizAngleDeg = +horizAngleDeg.toFixed(2);
  res.vertAngleDeg = +vertAngleDeg.toFixed(2);
  res.vertObliqueLevel = +clampNum(vertObliqueLevel, 0.0, 1.0).toFixed(4);
  res.dzM = +dz.toFixed(4);
  res.coneDeg = coneDeg;
  res.reliefAtten = +clampNum(reliefAtten, 0.0, 1.0).toFixed(4);
  res.internalReliefAtten = +clampNum(internalReliefAtten, 0.0, 1.0).toFixed(4);
  res.outOfConeLevel = +clampNum(outOfConeLevel, 0.0, 1.0).toFixed(4);
  res.edgeFrost = +edgeFrost.toFixed(4);
  res.dirX = +dirX.toFixed(4);
  res.dirY = +dirY.toFixed(4);
  res.isTooClose = isTooClose;
  res.isBehind = isBehind;
  res.inSweetSpot = !isBehind && !isTooClose && viewAngleDeg <= coneDeg;
  return res;
}

export function clampPhysPose(dxM, dyM, dzM, poseLimits) {
  const maxDx = poseLimits?.max_dx_m ?? 0.30;
  const maxDy = poseLimits?.max_dy_m ?? 0.30;
  const maxDz = poseLimits?.max_dz_m ?? 0.30;
  return {
    dxM: clampNum(dxM, -maxDx, maxDx),
    dyM: clampNum(dyM, -maxDy, maxDy),
    dzM: clampNum(dzM, -maxDz, maxDz),
  };
}

export function computeCandB2Pose(physDx, physDy, physDz, box, poseLimits, target = null) {
  const maxDx = poseLimits?.max_dx_m ?? 0.30;
  const maxDy = poseLimits?.max_dy_m ?? 0.30;
  const maxDz = poseLimits?.max_dz_m ?? 0.30;
  const clDx = clampNum(physDx, -maxDx, maxDx);
  const clDy = clampNum(physDy, -maxDy, maxDy);
  const clDz = clampNum(physDz, -maxDz, maxDz);

  const zFg = box?.z_fg_m ?? 0.7158;
  const coneDeg = box?.cone_half_angle_deg ?? 12.5;
  const g = box?.g ?? Math.min(1.0, (zFg * Math.tan((coneDeg * Math.PI) / 180.0)) / 0.30);
  const rXyVirt = g * 0.30;
  const rZPos = box?.r_z_pos_m ?? Math.min(0.30, 0.32 * zFg);
  const rZNeg = box?.r_z_neg_m ?? Math.min(0.30, 0.28 * zFg);
  const kneeFrac = box?.knee_frac ?? 0.833;
  const disableBlur = box?.disable_soft_degrade_blur ?? true;

  const vxRaw = g * clDx;
  const vyRaw = g * clDy;
  const vzRaw = g * clDz;
  const rZLim = vzRaw >= 0.0 ? rZPos : rZNeg;
  const vz = tanhSoftLimit(vzRaw, kneeFrac * rZLim, 1.10 * rZLim);

  const rXyNorm = Math.hypot(vxRaw, vyRaw) / Math.max(rXyVirt, 1e-4);
  let vx = vxRaw;
  let vy = vyRaw;
  if (rXyNorm > kneeFrac) {
    const rEff = kneeFrac + (1.10 - kneeFrac) * Math.tanh((rXyNorm - kneeFrac) / Math.max(1.10 - kneeFrac, 0.05));
    const sc = rEff / rXyNorm;
    vx = vxRaw * sc;
    vy = vyRaw * sc;
  }

  const sd = disableBlur ? 0.0 : Math.min(1.0, Math.max(0, rXyNorm - kneeFrac));

  if (target) {
    target.dxM = clDx;
    target.dyM = clDy;
    target.dzM = clDz;
    target.vx = vx;
    target.vy = vy;
    target.vz = vz;
    target.g = g;
    target.sd = sd;
    return target;
  }
  return {
    dxM: clDx,
    dyM: clDy,
    dzM: clDz,
    vx,
    vy,
    vz,
    g,
    sd,
    phys: [clDx, clDy, clDz],
    virt: [vx, vy, vz],
  };
}

export function applyKooimaCamera(camera, vx, vy, vz, intr, winSpec) {
  camera.position.set(vx, vy, -vz);
  camera.quaternion.identity();
  camera.updateMatrixWorld(true);

  const near = 0.05;
  const far = 60.0;
  const zWin = winSpec.zWin;
  const zw = Math.max(0.12, zWin - vz);
  const xL = ((winSpec.x0 - intr.cx) / intr.fx) * zWin;
  const xR = ((winSpec.x1 - intr.cx) / intr.fx) * zWin;
  const yB = ((intr.cy - winSpec.y1) / intr.fy) * zWin;
  const yT = ((intr.cy - winSpec.y0) / intr.fy) * zWin;

  camera.projectionMatrix.makePerspective(
    (near * (xL - vx)) / zw,
    (near * (xR - vx)) / zw,
    (near * (yT - vy)) / zw,
    (near * (yB - vy)) / zw,
    near,
    far
  );
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
}

/**
 * Stereo-preserving Cand-B2 micro-6DoF mapping for a viewer moving inside a full 6DoF virtual scene.
 *
 * Applies radial XY and Z soft-limiting to the CYCLOPEAN head center strictly inside
 * `(safeEnvelope - eyeRadius)` BEFORE adding the per-eye stereo offset `(g * ex, g * ey, g * ez)`:
 * - Guarantees ZERO vertical binocular disparity (`poseL.vy === poseR.vy` when `ey === 0`) on
 *   diagonal and extreme 6DoF walks (no independent per-eye radial rescaling).
 * - Preserves constant full binocular stereo separation (`poseR.vx - poseL.vx === 2 * g * ex`)
 *   without collapsing to 2D even when walking > +-1.0 m across the 3D virtual room.
 * - Mathematically guarantees both eyes remain strictly inside the zero-hole Cand-B2 12.5 deg cone
 *   by triangle inequality (`hypot(vx, vy) < 0.98 * r_xy_virt_m`).
 */
export function computeStereoCandB2Pose(
  headRelDx,
  headRelDy,
  headRelDz,
  eyeDeltaX,
  eyeDeltaY,
  eyeDeltaZ,
  box,
  poseLimits,
  stereoScale = 1.0,
  target = null,
  parallaxGain = 1.0,
  portalOptics = null
) {
  const maxDx = positiveFiniteOr(poseLimits?.max_dx_m, 0.30);
  const maxDy = positiveFiniteOr(poseLimits?.max_dy_m, 0.30);
  const maxDz = positiveFiniteOr(poseLimits?.max_dz_m, 0.30);
  const sScale = clampNum(stereoScale, 0.0, 2.5);
  const pGain = clampNum(Number.isFinite(parallaxGain) ? parallaxGain : 1.0, 0.4, 3.0);

  const zFg = box?.z_fg_m ?? 0.7158;
  const coneDeg = box?.cone_half_angle_deg ?? 12.5;
  const g = box?.g ?? Math.min(1.0, (zFg * Math.tan((coneDeg * Math.PI) / 180.0)) / 0.30);
  const rXyVirt = g * Math.min(maxDx, maxDy);
  const rZPos = box?.r_z_pos_m ?? Math.min(maxDz, 0.32 * zFg);
  const rZNeg = box?.r_z_neg_m ?? Math.min(maxDz, 0.28 * zFg);
  const kneeFrac = box?.knee_frac ?? 0.833;
  const disableBlur = box?.disable_soft_degrade_blur ?? true;

  // True physical portal optical coupling: use ONE unified scale for BOTH binocular eye half-IPD
  // and cyclopean head translation so binocular stereo depth and head-motion parallax depth agree 1:1
  // (zero cue conflict, zero rubber-face warping when moving head laterally or leaning in Z).
  let portalScale = g;
  if (portalOptics && positiveFiniteOr(portalOptics.zWinM, 0) > 0.05 && positiveFiniteOr(portalOptics.windowDistM, 0) > 0.2) {
    portalScale = clampNum(portalOptics.zWinM / portalOptics.windowDistM, g, 1.0);
  }

  // Unified inter-eye half-IPD offset scaled by the exact same `portalScale` as head motion,
  // safely bounded to <= 0.36 * rXyVirt so rich human stereo depth stays inside the 0-hole cone.
  const maxEyeVirtXy = Math.min(Math.min(maxDx, maxDy) * 0.35, rXyVirt * 0.36);
  const rawEx = (Number.isFinite(eyeDeltaX) ? eyeDeltaX : 0) * portalScale * sScale;
  const rawEy = (Number.isFinite(eyeDeltaY) ? eyeDeltaY : 0) * portalScale * sScale;
  const rawEyeXyLen = Math.hypot(rawEx, rawEy);
  const eyeXyScale = rawEyeXyLen > maxEyeVirtXy && rawEyeXyLen > 1e-6 ? maxEyeVirtXy / rawEyeXyLen : 1.0;
  const eyeVirtX = rawEx * eyeXyScale;
  const eyeVirtY = rawEy * eyeXyScale;
  const maxEyeVirtZ = Math.min(rZPos, rZNeg) * 0.30;
  const eyeVirtZ = clampNum((Number.isFinite(eyeDeltaZ) ? eyeDeltaZ : 0) * portalScale * sScale, -maxEyeVirtZ, maxEyeVirtZ);
  const rEyeVirtXy = Math.hypot(eyeVirtX, eyeVirtY);
  const absEyeVirtZ = Math.abs(eyeVirtZ);

  // Stay strictly inside the verified 0.98 * rXyVirt zero-hole Cand-B2 circle after adding stereo eye offset.
  const safeRxyCap = 0.98 * rXyVirt;
  const headRxyCap = Math.max(0.05 * rXyVirt, safeRxyCap - rEyeVirtXy);

  const hxIn = Number.isFinite(headRelDx) ? headRelDx : 0;
  const hyIn = Number.isFinite(headRelDy) ? headRelDy : 0;
  const hzIn = Number.isFinite(headRelDz) ? headRelDz : 0;

  const headVirtXRaw = portalScale * pGain * hxIn;
  const headVirtYRaw = portalScale * pGain * hyIn;

  // Strictly orthogonal (zero cross-axis coupling!) horizontal & vertical soft-limit budgets inscribed
  // inside the circular safeRxyCap cone (`0.865^2 + 0.5017^2 = 1.0`):
  // - Guarantees `d(vy)/d(hx) === 0` and `d(vx)/d(hy) === 0` everywhere (zero vertical bounce on horizontal sway!).
  // - Guarantees sitting/standing vertical height offsets NEVER starve horizontal left-right micro-6DoF.
  // - Guarantees `hypot(vx, vy) <= headRxyCap + rEyeVirtXy <= 0.98 * rXyVirt` (zero holes everywhere!).
  const headXCap = headRxyCap * 0.865;
  const headYCap = headRxyCap * 0.5017;
  const headVirtX = tanhSoftLimit(headVirtXRaw, kneeFrac * headXCap, headXCap);
  const headVirtY = tanhSoftLimit(headVirtYRaw, kneeFrac * headYCap, headYCap);

  const headVirtZRaw = portalScale * pGain * hzIn;
  const rZLim = headVirtZRaw >= 0.0 ? rZPos : rZNeg;
  const safeZCap = 0.98 * rZLim;
  const headZCap = Math.max(0.04 * rZLim, safeZCap - absEyeVirtZ);
  const headVirtZ = tanhSoftLimit(headVirtZRaw, kneeFrac * headZCap, headZCap);

  const vx = headVirtX + eyeVirtX;
  const vy = headVirtY + eyeVirtY;
  const vz = headVirtZ + eyeVirtZ;
  const invG = g > 1e-6 ? 1.0 / g : 1.0;
  const dxM = clampNum(vx * invG, -maxDx, maxDx);
  const dyM = clampNum(vy * invG, -maxDy, maxDy);
  const dzM = clampNum(vz * invG, -maxDz, maxDz);
  const sd = disableBlur ? 0.0 : Math.min(1.0, Math.max(0, Math.hypot(vx, vy) / Math.max(rXyVirt, 1e-4) - kneeFrac));

  if (target) {
    target.dxM = dxM;
    target.dyM = dyM;
    target.dzM = dzM;
    target.vx = vx;
    target.vy = vy;
    target.vz = vz;
    target.g = g;
    target.sd = sd;
    return target;
  }
  return {
    dxM,
    dyM,
    dzM,
    vx,
    vy,
    vz,
    g,
    sd,
    phys: [dxM, dyM, dzM],
    virt: [vx, vy, vz],
  };
}

/**
 * Computes 1:1 physical scale & vertical floor-grounding adjustments so spatial video
 * subjects and backgrounds sit naturally in real 6DoF rooms (rather than looking like
 * floating miniature cutouts).
 *
 * Returns `{ active: false, windowDistM: null, longEdgeDeg: null, baseYOffsetM: 0.0 }`
 * when outside a real 6DoF room, in Immersive Theater mode, or in captureMode.
 */
export function computeRealRoomScaleAdjust(
  winSpec,
  intrinsics,
  visionWindow,
  {
    inRealRoom = false,
    envFloorY = -1.35,
    videoBgRemoved = false,
    userCustomDist = false,
    userCustomScale = false,
    immersiveTheater = false,
    captureMode = false,
    cooptOptics = null,
    windowDistM = null,
    windowScale = null,
  } = {}
) {
  if (!inRealRoom || immersiveTheater || captureMode) {
    return { active: false, windowDistM: null, longEdgeDeg: null, baseYOffsetM: 0.0 };
  }

  const winW = positiveFiniteOr(winSpec?.winW, 576);
  const winH = positiveFiniteOr(winSpec?.winH, 1024);
  const aspect = Math.max(0.25, Math.min(4.0, winW / winH));

  const fx = Number.isFinite(Number(intrinsics?.fx)) ? Number(intrinsics.fx) : 0;
  const fy = Number.isFinite(Number(intrinsics?.fy)) ? Number(intrinsics.fy) : 0;
  const srcFovYDeg = fy > 10
    ? (2.0 * Math.atan((0.5 * winH) / fy) * 180.0) / Math.PI
    : (aspect < 1.0 ? 58.0 : 44.0);
  const srcFovXDeg = fx > 10
    ? (2.0 * Math.atan((0.5 * winW) / fx) * 180.0) / Math.PI
    : (2.0 * Math.atan(Math.tan((srcFovYDeg * Math.PI) / 360.0) * aspect) * 180.0) / Math.PI;

  let targetDistM = null;
  if (!userCustomDist && !cooptOptics?.recommendedWindowDistM) {
    targetDistM = aspect < 1.0 ? 1.58 : 1.62;
  }

  let targetLongDeg = null;
  if (!userCustomScale && !cooptOptics?.recommendedWindowScale && !visionWindow?.long_edge_deg) {
    if (aspect < 1.0) {
      targetLongDeg = clampNum(srcFovYDeg * 0.88, 48.0, 56.0);
    } else {
      const fromX = clampNum(srcFovXDeg * 0.86, 52.0, 62.0);
      const minLongForVert34 = (2.0 * Math.atan(Math.tan((17.0 * Math.PI) / 180.0) * aspect) * 180.0) / Math.PI;
      targetLongDeg = clampNum(Math.max(fromX, minLongForVert34), 52.0, 64.0);
    }
  }

  const fallbackDistM = userCustomDist
    ? positiveFiniteOr(windowDistM, positiveFiniteOr(visionWindow?.window_dist_m, 1.40))
    : positiveFiniteOr(
        cooptOptics?.recommendedWindowDistM,
        positiveFiniteOr(windowDistM, positiveFiniteOr(visionWindow?.window_dist_m, 1.40))
      );
  const effDist = clampNum(positiveFiniteOr(targetDistM, fallbackDistM), 0.65, 2.50);

  const effLongDeg = clampNum(
    positiveFiniteOr(targetLongDeg, positiveFiniteOr(visionWindow?.long_edge_deg, 42.0)),
    20.0,
    88.0
  );

  const fallbackScale = userCustomScale
    ? positiveFiniteOr(windowScale, positiveFiniteOr(visionWindow?.window_scale, 1.0))
    : positiveFiniteOr(
        cooptOptics?.recommendedWindowScale,
        positiveFiniteOr(windowScale, positiveFiniteOr(visionWindow?.window_scale, 1.0))
      );
  const effScale = clampNum(fallbackScale, 0.60, 2.00);

  const longEdgeM = 2.0 * effDist * Math.tan((effLongDeg * 0.5 * Math.PI) / 180.0) * effScale;
  const heightM = aspect >= 1.0 ? longEdgeM / aspect : longEdgeM;
  const halfH = heightM * 0.5;

  const safeFloorY = Number.isFinite(envFloorY) ? Number(envFloorY) : -1.35;
  let baseYOffsetM = 0.0;
  if (videoBgRemoved) {
    baseYOffsetM = clampNum(safeFloorY + halfH + 0.06, -0.52, -0.05);
  } else {
    baseYOffsetM = aspect < 0.85 ? -0.08 : 0.0;
  }

  return {
    active: true,
    windowDistM: targetDistM,
    longEdgeDeg: targetLongDeg,
    baseYOffsetM,
    srcFovXDeg,
    srcFovYDeg,
  };
}

/**
 * Smart clip + spatial-scene co-matching (scale, depth, grounding & lighting/color harmony).
 * Guarantees:
 *   1. Physical subject height matches real room architecture & furniture (close-up portraits stay
 *      head/shoulders scale instead of towering 1.6m tall; full-body clips stand ~1.58m on floor).
 *   2. Default depth respects the room's true front wall (`frontWallDistM - 0.22m`) so subjects
 *      never spawn behind glass walls or outside the room.
 *   3. Returns a gentle, skin-safe lighting/color harmony vector adapting clip white-balance,
 *      exposure, saturation, and shadow floor toward the selected spatial scene.
 */
export function computeSmartClipSceneMatch(clipMeta, roomMeta, opts = {}) {
  const winW = positiveFiniteOr(clipMeta?.winSpec?.winW ?? clipMeta?.src_width, 576);
  const winH = positiveFiniteOr(clipMeta?.winSpec?.winH ?? clipMeta?.src_height, 1024);
  const aspect = Math.max(0.25, Math.min(4.0, winW / winH));
  const isRealRoom = Boolean(roomMeta?.isRealRoom);
  const videoBgRemoved = Boolean(opts.videoBgRemoved);
  const hdrActive = Boolean(opts.hdrActive);

  const rm = roomMeta?.roomMetrics || {};
  const floorY = Number.isFinite(Number(rm.floorY ?? roomMeta?.floorY)) ? Number(rm.floorY ?? roomMeta.floorY) : -1.80;
  const ceilY = Number.isFinite(Number(rm.ceilY ?? roomMeta?.ceilY)) ? Number(rm.ceilY ?? roomMeta.ceilY) : 1.25;
  const roomHeightM = clampNum(positiveFiniteOr(rm.roomHeightM, ceilY - floorY), 2.1, 6.0);
  const frontWallDistM = positiveFiniteOr(rm.frontWallDistM, isRealRoom ? 2.4 : 6.0);
  const leftWallM = positiveFiniteOr(rm.leftWallDistM, 2.2);
  const rightWallM = positiveFiniteOr(rm.rightWallDistM, 2.2);
  const roomSpanW = leftWallM + rightWallM;
  const isOutdoor = Boolean(rm.isOutdoor);
  const safeStageDistM = positiveFiniteOr(rm.safeStageDistM, isRealRoom ? 1.56 : 1.48);

  const rso = sanitizeRealScaleOptics(clipMeta?.real_scale_optics);
  const explicitShotType = normalizeCanonicalShotType(
    rso?.shot_type ?? clipMeta?.shot_type,
    rso?.framing_kind
  );
  const framingKind = rso?.framing_kind
    || (explicitShotType === 'full_body'
      ? 'full_body'
      : (explicitShotType === 'closeup'
          ? 'portrait_closeup'
          : (explicitShotType === 'half_body'
              ? 'medium_body'
              : (explicitShotType === 'wide_scene' ? 'wide_scene' : (aspect < 0.85 ? 'full_body' : 'wide_scene')))));
  const shotType = explicitShotType || normalizeCanonicalShotType(null, framingKind) || (aspect < 0.85 ? 'full_body' : 'wide_scene');
  const cameraPitchDeg = clampNum(
    finiteOr(rso?.camera_pitch_deg ?? clipMeta?.camera_pitch_deg, 0.0),
    -35.0,
    35.0
  );
  const pitchYComp = clampNum(-Math.tan((cameraPitchDeg * Math.PI) / 180.0) * 0.22, -0.10, 0.10);
  const subHFrac = Number.isFinite(rso?.subject_height_fraction) && rso.subject_height_fraction > 0.05
    ? rso.subject_height_fraction
    : (shotType === 'closeup' ? 0.72 : (shotType === 'full_body' ? 0.82 : 0.68));

  // 1. Real-world 1:1 physical frame height (meters) — CONSTANT regardless of depth slider or videoBgRemoved!
  //    Calibrated to real adult human proportions (~1.70m full-body standing height) even on legacy clips
  //    without `real_scale_optics` so subjects never appear miniature beside 1:1 beds, tables & doorways.
  let baseFrameH;
  if (Number.isFinite(rso?.target_frame_height_m) && rso.target_frame_height_m > 0.35) {
    baseFrameH = rso.target_frame_height_m;
  } else if (framingKind === 'portrait_closeup') {
    baseFrameH = 0.90;
  } else if (framingKind === 'full_body') {
    const inferredFullH = clampNum(1.68 / Math.max(0.68, subHFrac), 1.82, 2.04);
    baseFrameH = inferredFullH;
  } else if (framingKind === 'medium_body') {
    baseFrameH = 1.36;
  } else {
    baseFrameH = aspect >= 1.0 ? 1.54 : 1.76;
  }

  // Respect room ceiling & wall-width envelope while preserving full 1:1 adult standing height (~1.95-2.05m frame)
  const maxHeightForRoom = isRealRoom && !isOutdoor
    ? clampNum(roomHeightM * 0.76, 1.55, 2.18)
    : 2.18;
  const maxWidthForRoom = isRealRoom && !isOutdoor
    ? clampNum(roomSpanW * 0.58, 1.55, 2.45)
    : 2.55;
  let physicalHeightM = clampNum(baseFrameH, 0.68, maxHeightForRoom);
  let physicalWidthM = physicalHeightM * aspect;
  if (physicalWidthM > maxWidthForRoom) {
    physicalWidthM = maxWidthForRoom;
    physicalHeightM = physicalWidthM / aspect;
  }

  // 2. Smart default distance inside the room — IDENTICAL for BG-ON and BG-OFF so toggling background removal
  //    NEVER shifts the subject forward/backward into room furniture while keeping back relief clear of front wall!
  const clipPrefDist = positiveFiniteOr(
    rso?.recommended_depth_m ?? rso?.recommended_window_dist_m,
    positiveFiniteOr(clipMeta?.vision_window?.window_dist_m, 1.58)
  );
  const frontWallMarginM = 0.45;
  const indoorMaxDist = (!isOutdoor && isRealRoom)
    ? clampNum(frontWallDistM - frontWallMarginM, 0.90, 2.35)
    : 2.30;
  const targetStageDist = isRealRoom
    ? Math.min(safeStageDistM, indoorMaxDist)
    : clipPrefDist;
  // Blend clip preference with room stage depth while staying strictly inside the room
  const smartDistM = clampNum(
    isRealRoom ? Math.min(indoorMaxDist, 0.45 * clipPrefDist + 0.55 * targetStageDist) : clipPrefDist,
    0.90,
    2.35
  );

  // 3. Unified physical vertical placement (IDENTICAL for BG-ON & BG-OFF in real rooms):
  //    - `full_body`: feet stand firmly on `floorY` (+0.04m cushion) at true 180cm/135cm eye-height standard,
  //      so toggling background removal NEVER teleports the subject vertically into furniture!
  //    - `half_body` / `closeup`: comfortable eye-level height with camera-pitch alignment.
  //    - `wide_scene` (landscape): head near adult eye level, lower frame grounded cleanly above floor.
  let baseYOffsetM = 0.0;
  const bustBottomFade = Boolean(
    videoBgRemoved && (shotType === 'closeup' || shotType === 'half_body' || (shotType !== 'full_body' && aspect >= 1.15))
  );
  const shadowScale = shotType === 'full_body'
    ? 1.0
    : (shotType === 'half_body' ? 0.36 : (shotType === 'closeup' ? 0.16 : 0.45));
  if (isRealRoom) {
    if (shotType === 'closeup') {
      baseYOffsetM = clampNum(-0.06 + pitchYComp, -0.18, 0.08);
    } else if (shotType === 'half_body') {
      baseYOffsetM = clampNum(-0.08 + pitchYComp, -0.15, 0.08);
    } else if (shotType === 'full_body') {
      const bottomNorm = Array.isArray(rso?.subject_bbox_norm) ? rso.subject_bbox_norm[3] : 0.96;
      const footLocalY = (0.5 - clampNum(bottomNorm, 0.65, 1.0)) * physicalHeightM;
      const minFloorOff = Math.min(-0.52, floorY + physicalHeightM * 0.40);
      baseYOffsetM = clampNum(floorY - footLocalY + 0.04 + pitchYComp * 0.45, minFloorOff, -0.05);
    } else {
      if (aspect >= 1.15) {
        const minWideOff = Math.min(-0.24, floorY + physicalHeightM * 0.50 + 0.04);
        baseYOffsetM = clampNum(floorY + physicalHeightM * 0.72 + pitchYComp, minWideOff, -0.06);
      } else {
        const minFloorOff = Math.min(-0.52, floorY + physicalHeightM * 0.40);
        baseYOffsetM = clampNum(floorY + physicalHeightM * 0.5 + 0.04, minFloorOff, -0.05);
      }
    }
  }

  // 4. Smart clip-to-scene lighting, white-balance, directional rim & cast shadow harmony (Items 2 & 14)
  const roomLight = roomMeta?.lighting || {};
  const clipLight = sanitizeSceneLighting(
    clipMeta?.scene_lighting || (Array.isArray(clipMeta?.subject_key_light_dir) ? { subject_key_light_dir: clipMeta.subject_key_light_dir } : null)
  );
  const clipHdrP50 = optionalClampedNum(clipMeta?.hdr_stats?.p50_lin, 0.03, 0.65);

  const normVec3 = (arr, fb) => {
    const x = Number.isFinite(Number(arr?.[0])) ? Number(arr[0]) : fb[0];
    const y = Number.isFinite(Number(arr?.[1])) ? Number(arr[1]) : fb[1];
    const z = Number.isFinite(Number(arr?.[2])) ? Number(arr[2]) : fb[2];
    const len = Math.hypot(x, y, z);
    return len > 1e-5 ? [x / len, y / len, z / len] : [...fb];
  };
  const roomKeyDir = normVec3(roomLight.keyDir, [0.15, 0.62, -0.77]);
  const rawSubKey = clipLight?.subject_key_light_dir || clipMeta?.subject_key_light_dir || clipLight?.key_light_dir || null;
  const subKeyDir = Array.isArray(rawSubKey) && rawSubKey.length >= 3 ? normVec3(rawSubKey, roomKeyDir) : null;
  // Blend room primary light source (62%) with subject's lit-face normal (38%) so rim light & cast shadow
  // naturally respond to BOTH the room's window/sunlight direction AND the person's lit cheek/shoulder!
  const effectiveKeyDir = subKeyDir
    ? normVec3(
        [
          0.62 * roomKeyDir[0] + 0.38 * subKeyDir[0],
          Math.max(0.22, 0.62 * Math.abs(roomKeyDir[1]) + 0.38 * Math.max(0.15, subKeyDir[1])),
          0.62 * roomKeyDir[2] + 0.38 * subKeyDir[2],
        ],
        roomKeyDir
      )
    : normVec3([roomKeyDir[0], Math.max(0.22, Math.abs(roomKeyDir[1])), roomKeyDir[2]], [0.15, 0.62, -0.77]);

  // World-space XZ floor shadow cast vector pointing AWAY from effectiveKeyDir
  const horizKeyLen = Math.hypot(effectiveKeyDir[0], effectiveKeyDir[2]);
  const elevKeyY = Math.max(0.42, Math.abs(effectiveKeyDir[1]) || 0.58);
  const castMag = clampNum((horizKeyLen / elevKeyY) * 0.52, 0.0, 0.62);
  const shadowCastVec = horizKeyLen > 1e-4
    ? [
        Number(((-effectiveKeyDir[0] / horizKeyLen) * castMag).toFixed(4)),
        Number(((-effectiveKeyDir[2] / horizKeyLen) * castMag).toFixed(4)),
      ]
    : [0.0, 0.18];

  // 2D subject silhouette rim light direction (in +X right, +Y up subject space) & room key tint
  const rim2DLen = Math.hypot(effectiveKeyDir[0], Math.max(0.18, effectiveKeyDir[1]));
  const rimLightDir2D = rim2DLen > 1e-4
    ? [
        Number((effectiveKeyDir[0] / rim2DLen).toFixed(4)),
        Number((Math.max(0.18, effectiveKeyDir[1]) / rim2DLen).toFixed(4)),
      ]
    : [0.0, 1.0];

  const roomAmb = Array.isArray(roomLight.ambientRgb) && roomLight.ambientRgb.length >= 3
    ? roomLight.ambientRgb.map((v) => clampNum(Number(v) || 1.0, 0.72, 1.32))
    : [1.0, 1.0, 1.0];
  const rawRoomKeyRgb = Array.isArray(roomLight.keyRgb) && roomLight.keyRgb.length >= 3
    ? roomLight.keyRgb.map((v) => clampNum(Number(v) || 1.0, 0.68, 1.42))
    : roomAmb;
  const keyRgbMax = Math.max(0.5, rawRoomKeyRgb[0], rawRoomKeyRgb[1], rawRoomKeyRgb[2]);
  const rimLightColor = rawRoomKeyRgb.map((v) => Number(clampNum(v / keyRgbMax, 0.55, 1.05).toFixed(4)));
  const rimStrength = videoBgRemoved
    ? Number((isRealRoom ? (roomLight.daylight === false ? 0.24 : 0.34) : 0.16).toFixed(3))
    : 0.0;

  const clipTint = Array.isArray(clipLight?.tint_rgb) && clipLight.tint_rgb.length >= 3
    ? clipLight.tint_rgb.map((v) => clampNum(Number(v) || 1.0, 0.72, 1.32))
    : [1.0, 1.0, 1.0];

  // Adapt white balance smoothly toward the room without over-tinting skin tones
  const adaptWb = isRealRoom ? (videoBgRemoved ? 0.36 : 0.24) : 0.10;
  const rawTint = [0, 1, 2].map((i) => {
    const ratio = roomAmb[i] / Math.max(0.55, clipTint[i]);
    const blended = 1.0 + (ratio - 1.0) * adaptWb;
    return clampNum(blended, 0.88, 1.12);
  });
  const tintMean = (rawTint[0] + rawTint[1] + rawTint[2]) / 3.0;
  const tintRgb = rawTint.map((v) => Number((v / Math.max(0.5, tintMean)).toFixed(4)));

  const roomLuma = clampNum(Number(roomLight.meanLumaLin) || (isRealRoom ? 0.32 : 0.14), 0.06, 0.65);
  const clipLuma = clampNum(
    Number(clipLight?.fg_mean_luma_lin ?? clipLight?.mean_luma_lin ?? clipHdrP50) || 0.22,
    0.04,
    0.75
  );
  let exposureGain = 1.0;
  if (isRealRoom) {
    const lumaRatio = roomLuma / Math.max(0.05, clipLuma);
    if (hdrActive) {
      // Gentle HDR-safe room exposure matching (preserves XDR highlight headroom & avoids white clip)
      exposureGain = clampNum(Math.pow(lumaRatio, videoBgRemoved ? 0.14 : 0.09), 0.92, 1.09);
    } else {
      exposureGain = clampNum(Math.pow(lumaRatio, videoBgRemoved ? 0.22 : 0.15), 0.86, 1.16);
    }
  }
  const shadowLift = (isRealRoom && roomLight.daylight !== false)
    ? (hdrActive
      ? clampNum((roomLuma - 0.16) * (videoBgRemoved ? 0.025 : 0.012), 0.0, 0.010)
      : clampNum((roomLuma - 0.14) * (videoBgRemoved ? 0.045 : 0.022), 0.0, 0.020))
    : 0.0;
  const roomSat = clampNum(Number(roomLight.saturation) || 0.22, 0.05, 0.70);
  const clipSat = clampNum(Number(clipLight?.saturation) || 0.26, 0.05, 0.80);
  const satScale = isRealRoom
    ? clampNum(1.0 + (roomSat - clipSat) * (videoBgRemoved ? 0.22 : 0.14), 0.90, 1.08)
    : 1.0;
  const strength = isRealRoom ? (videoBgRemoved ? 0.72 : 0.45) : 0.14;
  // Claude branch (agy round-16 request): in dark rooms a background-removed person dims toward the room's light level
  // (square-root law keeps them readable, as if lit by the room's lamps). Daylight rooms (meanLumaLin >= 0.2) and window
  // mode (a screen should stay bright) keep 1.0. Applied in full by the video shaders (`uSubjectRoomGain`).
  const roomDarkness = clampNum((0.20 - roomLuma) / 0.14, 0.0, 1.0);
  const darkTarget = clampNum(Math.sqrt(roomLuma / 0.25), 0.45, 1.0);
  const subjectRoomGain = (isRealRoom && videoBgRemoved) ? 1.0 - (1.0 - darkTarget) * roomDarkness : 1.0;
  // Claude branch (agy round-17 request): white balance of a background-removed person toward the room's light colour
  // (55% key + 45% ambient, relative to the clip's own cast): half-way in dark rooms where that light defines the look
  // (firelight, lamps, cinema glow), 30% in bright rooms. Luminance-preserving (exposure stays with exposureGain /
  // subjectRoomGain) and divided by the tint the generic harmony already applies, so the person ends up exactly that far
  // toward the room light. Applied in linear light by the video shaders (`uSubjectWbRgb`).
  let subjectWbRgb = [1.0, 1.0, 1.0];
  if (isRealRoom && videoBgRemoved) {
    const lumW = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    const light = [0, 1, 2].map((i) => 0.55 * rawRoomKeyRgb[i] + 0.45 * roomAmb[i]);
    const lightY = Math.max(0.3, lumW(light));
    const clipY = Math.max(0.3, lumW(clipTint));
    const wbK = 0.30 + 0.20 * roomDarkness;
    const raw = [0, 1, 2].map((i) => {
      const target = Math.pow((light[i] / lightY) / Math.max(0.3, clipTint[i] / clipY), wbK);
      const already = 1.0 + (tintRgb[i] - 1.0) * strength * 0.55;
      return target / Math.max(0.5, already);
    });
    // keep the warm-cool (r vs b) part of the shift and damp the green-magenta part to 40%: skin reads a green cast as
    // unwell long before it reads a warm or cool one
    const lr = Math.log(raw[0]), lg = Math.log(raw[1]), lb = Math.log(raw[2]);
    const warm = (lr - lb) * 0.5;
    const gm = (lg - (lr + lb) * 0.5) * 0.4;
    const shaped = [Math.exp(warm - gm / 3), Math.exp((2 * gm) / 3), Math.exp(-warm - gm / 3)];
    const shapedY = Math.max(0.3, lumW(shaped));
    subjectWbRgb = shaped.map((v) => Number(clampNum(v / shapedY, 0.85, 1.2).toFixed(4)));
  }

  return {
    framingKind,
    shotType,
    cameraPitchDeg: Number(cameraPitchDeg.toFixed(2)),
    bustBottomFade,
    shadowScale: Number(shadowScale.toFixed(3)),
    subHFrac,
    aspect,
    physicalWidthM: Number(physicalWidthM.toFixed(4)),
    physicalHeightM: Number(physicalHeightM.toFixed(4)),
    smartDistM: Number(smartDistM.toFixed(4)),
    baseYOffsetM: Number(baseYOffsetM.toFixed(4)),
    defaultScale: 1.0,
    effectiveKeyDir: effectiveKeyDir.map((v) => Number(v.toFixed(4))),
    shadowCastVec,
    rimLightDir2D,
    rimLightColor,
    rimStrength,
    lightingHarmony: {
      tintRgb,
      exposureGain: Number(exposureGain.toFixed(4)),
      shadowLift: Number(shadowLift.toFixed(4)),
      satScale: Number(satScale.toFixed(4)),
      strength: Number(strength.toFixed(3)),
      subjectRoomGain: Number(subjectRoomGain.toFixed(4)),
      subjectWbRgb,
    },
  };
}

/**
 * Computes physical world-space dimensions (meters) of the floating Apple Vision Spatial Window
 * anchored inside the 3D 6DoF virtual environment.
 *
 * When `opts.physicalHeightM` (> 0) or `opts.lockPhysicalScale` is set, the window's world size in meters
 * stays CONSTANT as `windowDistM` / `offsetZ` changes — guaranteeing true real-world perspective
 * (moving the subject farther away naturally makes them look smaller instead of inflating them into giants).
 */
export function computeWindowWorldMetrics(winSpec, visionWindow, opts = {}) {
  const winWpx = positiveFiniteOr(winSpec?.winW, 576);
  const winHpx = positiveFiniteOr(winSpec?.winH, 1024);
  const aspect = Math.max(0.25, Math.min(4.0, winWpx / winHpx));

  let realRoomAdj = null;
  if (opts && opts.matchRoomRealScale) {
    realRoomAdj = computeRealRoomScaleAdjust(winSpec, opts.intrinsics, visionWindow, {
      inRealRoom: true,
      envFloorY: opts.envFloorY,
      videoBgRemoved: Boolean(opts.videoBgRemoved),
      userCustomDist: Boolean(opts.userCustomDist),
      userCustomScale: Boolean(opts.userCustomScale),
      immersiveTheater: Boolean(opts.immersiveTheater),
      captureMode: Boolean(opts.captureMode),
      cooptOptics: opts.cooptOptics || null,
      windowDistM: opts.windowDistM,
      windowScale: opts.windowScale,
    });
  }

  const baseWinDistM = positiveFiniteOr(visionWindow?.window_dist_m, 1.40);
  const adjDistM = (realRoomAdj?.active && Number.isFinite(realRoomAdj.windowDistM))
    ? realRoomAdj.windowDistM
    : opts.windowDistM;
  const winDistM = clampNum(positiveFiniteOr(adjDistM, baseWinDistM), 0.65, 2.50);
  const metaScale = positiveFiniteOr(visionWindow?.window_scale, 1.0);
  const scale = clampNum(positiveFiniteOr(opts.windowScale, metaScale), 0.45, 2.00);
  const immersiveTheater = Boolean(opts.immersiveTheater);
  const defaultLongDeg = immersiveTheater
    ? (aspect >= 1.2 ? 62.0 : 52.0)
    : 42.0;
  const metaLongDeg = positiveFiniteOr(visionWindow?.long_edge_deg, defaultLongDeg);
  const adjLongDeg = (realRoomAdj?.active && Number.isFinite(realRoomAdj.longEdgeDeg))
    ? realRoomAdj.longEdgeDeg
    : opts.longEdgeDeg;
  const longEdgeDeg = clampNum(positiveFiniteOr(adjLongDeg, metaLongDeg), 20.0, 88.0);

  let widthM;
  let heightM;
  if (Number.isFinite(Number(opts.physicalHeightM)) && Number(opts.physicalHeightM) > 0.25) {
    // True constant-meter physical sizing (depth-invariant so moving far away obeys real perspective!)
    heightM = clampNum(Number(opts.physicalHeightM) * scale, 0.32, 2.40);
    widthM = heightM * aspect;
  } else {
    const sizeDistM = opts.lockPhysicalScale
      ? clampNum(positiveFiniteOr(opts.referenceDistM, baseWinDistM), 0.85, 2.00)
      : winDistM;
    const longEdgeM = 2.0 * sizeDistM * Math.tan((longEdgeDeg * 0.5 * Math.PI) / 180.0) * scale;
    widthM = aspect >= 1.0 ? longEdgeM : longEdgeM * aspect;
    heightM = aspect >= 1.0 ? longEdgeM / aspect : longEdgeM;
  }
  const minDimM = Math.min(widthM, heightM);

  const cornerRatio = clampNum(
    immersiveTheater ? 0.085 : finiteOr(visionWindow?.corner_radius_ratio, 0.045),
    0.0,
    0.25
  );
  const featherRatio = clampNum(
    opts.featherOverride !== null && opts.featherOverride !== undefined
      ? opts.featherOverride
      : (immersiveTheater ? 0.085 : finiteOr(visionWindow?.feather_window_ratio, 0.055)),
    0.0,
    0.25
  );
  const glowOutRatio = clampNum(
    immersiveTheater ? 0.065 : finiteOr(visionWindow?.glow_outward_ratio, 0.06),
    0.0,
    0.35
  );
  const glowIntensity = clampNum(
    immersiveTheater ? 0.22 : finiteOr(visionWindow?.glow_intensity, 0.14),
    0.0,
    1.0
  );

  const cornerRadiusM = cornerRatio * minDimM;
  const featherM = featherRatio * minDimM;
  const glowOutwardM = glowOutRatio * minDimM;
  const glowPadM = Math.max(0.03, glowOutwardM * 3.2 + 0.02);

  return {
    aspect,
    winDistM,
    widthM,
    heightM,
    halfW: widthM * 0.5,
    halfH: heightM * 0.5,
    quadHalfW: widthM * 0.5 + glowPadM,
    quadHalfH: heightM * 0.5 + glowPadM,
    cornerRadiusM,
    featherM,
    glowOutwardM,
    glowIntensity,
    boxDepthM: Math.max(0.32, Math.min(0.75, minDimM * 0.72)),
  };
}

function cubicSmoothstep01(edge0, edge1, x) {
  const span = edge1 - edge0;
  const t = Math.abs(span) > 1e-6 ? clampNum((x - edge0) / span, 0.0, 1.0) : (x >= edge1 ? 1.0 : 0.0);
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Exact 3D Euclidean distance (meters, >= 0) from `headPos` to the closest point on a bounded
 * oriented spatial window rectangle centered at `winCenter` with orthonormal axes `winRight`/`winUp`
 * and half-extents `(halfW, halfH)`.
 * Prevents oblique/tilted placements (e.g., pitch = -90°, yaw = ±85°) from collapsing `rawDistM <= 0`
 * when the signed plane distance approaches or crosses zero outside the window rectangle.
 */
export function computeDistanceToBoundedWindow(headPos, winCenter, winRight, winUp, halfW, halfH) {
  const gx = (v) => (Array.isArray(v) ? Number(v[0] || 0) : Number(v?.x || 0));
  const gy = (v) => (Array.isArray(v) ? Number(v[1] || 0) : Number(v?.y || 0));
  const gz = (v) => (Array.isArray(v) ? Number(v[2] || 0) : Number(v?.z || 0));

  let rx = gx(winRight), ry = gy(winRight), rz = gz(winRight);
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    rx /= rLen; ry /= rLen; rz /= rLen;
  } else {
    rx = 1; ry = 0; rz = 0;
  }

  let ux = gx(winUp), uy = gy(winUp), uz = gz(winUp);
  const uLen = Math.hypot(ux, uy, uz);
  if (uLen > 1e-6) {
    ux /= uLen; uy /= uLen; uz /= uLen;
  } else {
    ux = 0; uy = 1; uz = 0;
  }

  // Right-handed normal: winRight x winUp
  let nx = ry * uz - rz * uy;
  let ny = rz * ux - rx * uz;
  let nz = rx * uy - ry * ux;
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen > 1e-6) {
    nx /= nLen; ny /= nLen; nz /= nLen;
  } else {
    nx = 0; ny = 0; nz = 1;
  }

  const dx = gx(headPos) - gx(winCenter);
  const dy = gy(headPos) - gy(winCenter);
  const dz = gz(headPos) - gz(winCenter);

  const localX = dx * rx + dy * ry + dz * rz;
  const localY = dx * ux + dy * uy + dz * uz;
  const localZ = dx * nx + dy * ny + dz * nz;

  const hw = Number.isFinite(halfW) ? Math.max(0.0, Number(halfW)) : 0.0;
  const hh = Number.isFinite(halfH) ? Math.max(0.0, Number(halfH)) : 0.0;

  const ex = localX - clampNum(localX, -hw, hw);
  const ey = localY - clampNum(localY, -hh, hh);
  return Math.hypot(ex, ey, localZ);
}

/**
 * True 1:1 close-up walk-in & natural pass-through near-field optics controller (v2.3.25).
 * Eliminates the legacy 0.42m / 0.52m air wall: preserves physical `headPos` strictly 1:1
 * all the way up to `dMin = 0.04m` and allows natural pass-through without bouncing or clamping
 * backwards (`dPhys === raw`), keeping constant perspective FOV (`macroZoom === 1.0`) and
 * dynamically tightening `zNearM` down to `0.005m` inside `0.12m` for crisp close inspection.
 */
export function computeNearFieldCushion(dRaw, { isSbs = false, isBulletScene = false } = {}) {
  const dMin = 0.04;
  const dKnee = isSbs ? 0.14 : (isBulletScene ? 0.10 : 0.12);
  const raw = Number.isFinite(dRaw) ? dRaw : 1.0;
  const absRaw = Math.abs(raw);
  const dPhys = raw; // Strict 1:1 physical head position — NEVER bounces or clamps backwards!
  const dEff = Math.max(dMin, absRaw);
  const excessM = Math.max(0.0, dKnee - raw);
  const closeFrac = cubicSmoothstep01(0.45, dMin, absRaw);
  // Dynamic near plane: tightens smoothly down to 0.005m when distToWindow < 0.12m
  let zNearM;
  if (absRaw <= dMin) {
    zNearM = 0.005;
  } else if (absRaw < 0.12) {
    const t = (absRaw - dMin) / (0.12 - dMin);
    zNearM = 0.005 + (0.0144 - 0.005) * t;
  } else {
    zNearM = clampNum(absRaw * 0.12, 0.0144, 0.045);
  }
  return {
    dEff,
    dPhys,
    closeFrac,
    zNearM,
    macroZoom: 1.0,
    dKnee,
    dMin,
    excessM,
  };
}

/**
 * Percival / Shibata dioptric VAC comfort controller for VR SBS stereo baseline (v2.3.25).
 * Preserves 100% physical IPD all the way down to `0.30 m` (was `0.72 m`), easing gently
 * only inside `0.30 m -> 0.08 m` down to a floor of `0.45 * ipdM` so close stereo detail stays natural.
 */
export function computePercivalComfortIpd(
  ipdM,
  dEff,
  { zFocal = 1.80, dVacKnee = 0.30, dVacFloor = 0.08, rMin = 0.45 } = {}
) {
  const baseIpd = positiveFiniteOr(ipdM, 0.063);
  const absD = Number.isFinite(dEff) ? Math.abs(dEff) : dVacKnee;
  if (absD >= dVacKnee) {
    return baseIpd;
  }
  const smooth = cubicSmoothstep01(dVacFloor, dVacKnee, absD);
  const r = clampNum(rMin + (1.0 - rMin) * smooth, rMin, 1.0);
  return baseIpd * r;
}

/**
 * Mono constant wide-context FOV (`tan(theta_y / 2)`) independent of head Z (Eq. 4).
 * Ensures neutral window fill stays <= 58% V / 64% H and H-FOV >= 90 deg on 16:9.
 */
export function computeMonoWideFovTanY(widthM, heightM, winDistM, aspect, rollRad = 0) {
  const w = positiveFiniteOr(widthM, 1.075);
  const h = positiveFiniteOr(heightM, 0.605);
  const dWin = Math.max(0.20, positiveFiniteOr(winDistM, 1.40));
  const safeAspect = Math.max(0.20, positiveFiniteOr(aspect, 16.0 / 9.0));
  const r = Number.isFinite(rollRad) ? rollRad : 0.0;
  const absCosR = Math.abs(Math.cos(r));
  const absSinR = Math.abs(Math.sin(r));
  const effW = absSinR > 0.01 ? (absCosR * w + absSinR * h) : w;
  const effH = absSinR > 0.01 ? (absSinR * w + absCosR * h) : h;
  const minTan32 = Math.tan((32.0 * Math.PI) / 180.0);
  const tanWinY = (effH / 0.58) / (2.0 * dWin);
  const tanWinX = ((effW / 0.64) / safeAspect) / (2.0 * dWin);
  return clampNum(Math.max(minTan32, tanWinY, tanWinX), 0.6009, 0.9004);
}

/**
 * Builds an NDC-scaled asymmetric off-axis eye frustum & OpenGL RH column-major 4x4 projection matrix (Eq. 3).
 * In SBS mode, applies `asym = 0.04` NDC nasal/temporal peripheral asymmetry alongside `ndcShift`,
 * guaranteeing `leftProj[8] < 0`, `rightProj[8] > 0`, `|P_L[8] - P_R[8]| >= 0.08`, and `P[9] === 0`.
 */
export function buildAsymmetricEyeFrustum({
  tanHalfFovY,
  aspect,
  ndcShift = 0,
  isRightEye = false,
  isSbs = false,
  near = 0.02,
  far = 60.0,
} = {}) {
  const safeTanY = Math.max(1e-4, positiveFiniteOr(tanHalfFovY, 1.0));
  const safeAspect = Math.max(0.1, positiveFiniteOr(aspect, 1.0));
  const n = clampNum(Number.isFinite(near) ? near : 0.02, 0.004, 1.0);
  const f = Math.max(n + 1.0, Number.isFinite(far) ? far : 60.0);
  const shiftMag = Number.isFinite(ndcShift) ? ndcShift : 0.0;
  const asym = isSbs ? 0.04 : 0.0;
  const totalShiftNdc = shiftMag + asym;
  const signedShiftNdc = isRightEye ? totalShiftNdc : -totalShiftNdc;

  const halfWAtNear = n * safeAspect * safeTanY;
  const halfHAtNear = n * safeTanY;
  const left = halfWAtNear * (-1.0 + signedShiftNdc);
  const right = halfWAtNear * (1.0 + signedShiftNdc);
  const bottom = -halfHAtNear;
  const top = halfHAtNear;

  const rl = Math.max(right - left, 1e-6);
  const tb = Math.max(top - bottom, 1e-6);
  const nf = 1.0 / (n - f);
  const elements = [
    (2.0 * n) / rl, 0, 0, 0,
    0, (2.0 * n) / tb, 0, 0,
    (right + left) / rl, (top + bottom) / tb, (f + n) * nf, -1,
    0, 0, (2.0 * f * n) * nf, 0,
  ];
  return { left, right, bottom, top, near: n, far: f, elements };
}
