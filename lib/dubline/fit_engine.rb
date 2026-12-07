# frozen_string_literal: true

# 配音时间轴贴合度引擎
#
# 核心模型：
#   每种语言有自己的“计字单位”（汉字 / モーラ / 音节 / 字母）、自然语速、
#   可听懂的语速上限、口型误差容忍度、换气最小间隙和标点停顿表。
#   每条台词有片方给定的“张嘴-合嘴窗口”（口型锚点 + 原片换气点），
#   以及压混 BGM 区段给出的清晰度语速上限系数。
#
#   natural_need_ms = 单位数 / 自然语速 * 1000 + 标点停顿
#   cram_need_ms    = 单位数 / (语速上限 * 音乐系数) * 1000 + 压缩后停顿
#
#   ok       自然语速即可容纳，且剩余余量 >= 该语言口型容忍度
#   tight    自然语速放不下，但加速/压缩停顿后可以塞入（伴随换气风险）
#   overflow 即使塞到语速上限也放不下 -> 必须改译文或改时间轴
module Dubline
  module FitEngine
    MIN_GAP_MS = 120        # 相邻台词窗口之间至少保留的间隙
    PAUSE_TIGHTEN = 0.65    # 极限塞入时标点停顿可压缩到的比例
    ROUND = 10              # 时间轴建议取整粒度

    module_function

    # 按语言计数“发音计时单位”
    def count_units(profile, text)
      case profile['counter']
      when 'han'
        text.scan(/\p{Han}/).length
      when 'mora'
        # 日语：汉字按 2 拍（近似音读），假名（含小写假名）每个 1 拍
        n = 0
        text.each_char do |ch|
          if ch =~ /\p{Han}/
            n += 2
          elsif ch =~ /[\p{Hiragana}\p{Katakana}]/
            n += 1
          end
        end
        n
      when 'syllable'
        count_latin_syllables(text)
      when 'letters'
        text.scan(/\p{Arabic}/).length
      else
        text.gsub(/\s+/, '').length
      end
    end

    # 拉丁语系音节估算：元音连续段（双元音/三合元音算一个音节核）
    def count_latin_syllables(text)
      text.downcase.scan(/[aeiouáéíóúüý]+/).length
    end

    # 与某条 cue 窗口相交的音乐/压混区段（取约束最强的一个系数）
    def music_overlaps(data, cue)
      data['music_regions'].select do |m|
        m['end_ms'] > cue['mouth_start_ms'] && m['start_ms'] < cue['mouth_end_ms']
      end
    end

    def effective_window(cue, lang_code, data)
      tr = cue['translations'][lang_code] || {}
      ov = tr['timeline_override'] || {}
      ds = ov['delta_start_ms'].to_i
      de = ov['delta_end_ms'].to_i
      start_ms = cue['mouth_start_ms'].to_i + ds
      end_ms = cue['mouth_end_ms'].to_i + de
      { start_ms: start_ms, end_ms: end_ms, window_ms: end_ms - start_ms,
        delta_start_ms: ds, delta_end_ms: de }
    end

    # 对一段译文做完整贴合度分析。text 缺省取该语言当前译文。
    def analyze(data, cue, lang_code, text = nil)
      profile = data['languages'].find { |l| l['code'] == lang_code } || data['languages'].first
      tr = cue['translations'][lang_code] || {}
      text = (text.nil? || text.empty?) ? tr['text'].to_s : text

      win = effective_window(cue, lang_code, data)
      window_ms = win[:window_ms]

      units = count_units(profile, text)
      pause_ms = 0
      pause_count = 0
      text.each_char do |ch|
        p = profile['pauses'][ch].to_i
        if p > 0
          pause_ms += p
          pause_count += 1
        end
      end

      overlaps = music_overlaps(data, cue)
      factor = overlaps.map { |m| m['cap_factor'].to_f }.min || 1.0
      cap_rate = (profile['max_rate'].to_f * factor).round(2)

      natural_speech_ms = units / profile['rate'].to_f * 1000.0
      natural_need_ms = natural_speech_ms + pause_ms

      cram_speech_ms = units / cap_rate * 1000.0
      cram_pause_ms = (pause_ms * PAUSE_TIGHTEN).round
      cram_need_ms = cram_speech_ms + cram_pause_ms

      tol = profile['lip_tolerance_ms'].to_i

      if natural_need_ms <= window_ms && (window_ms - natural_need_ms) >= tol
        status = 'ok'
      elsif cram_need_ms <= window_ms
        status = 'tight'
      else
        status = 'overflow'
      end

      # 在保留完整标点停顿的前提下，塞进窗口所需的语速
      req_rate = if window_ms > pause_ms && units > 0
                   (units / ((window_ms - pause_ms) / 1000.0)).round(2)
                 else
                   nil
                 end
      pace_ratio_pct = req_rate ? (req_rate / profile['rate'].to_f * 100.0).round : nil

      # 自然语速下要砍掉多少单位才能恰好放下（供“压缩措辞”建议）
      fit_units = ((window_ms - pause_ms) / 1000.0 * profile['rate'].to_f).floor
      compress_units = [0, units - fit_units].max

      # 换气风险：极限塞入时每个停顿平均间隙低于该语言最小换气量
      avg_tight_gap = pause_count > 0 ? (cram_pause_ms.to_f / pause_count) : nil
      breath_risk = status != 'ok' && pause_count > 0 &&
                    !avg_tight_gap.nil? && avg_tight_gap < profile['breath_min_ms'].to_i

      {
        lang: lang_code,
        profile: {
          code: profile['code'], name: profile['name'], native: profile['native'],
          unit: profile['unit'], counter: profile['counter'],
          rate: profile['rate'], max_rate: profile['max_rate'],
          lip_tolerance_ms: tol, breath_min_ms: profile['breath_min_ms'],
          stress: profile['stress'], rtl: profile['rtl']
        },
        text: text,
        units: units,
        pause_ms: pause_ms,
        pause_count: pause_count,
        base_window_ms: cue['mouth_end_ms'] - cue['mouth_start_ms'],
        window_start_ms: win[:start_ms],
        window_end_ms: win[:end_ms],
        window_ms: window_ms,
        delta_start_ms: win[:delta_start_ms],
        delta_end_ms: win[:delta_end_ms],
        music_factor: factor,
        cap_rate: cap_rate,
        music_regions: overlaps.map { |m| { id: m['id'], label: m['label'], kind: m['kind'],
                                            cap_factor: m['cap_factor'], note: m['note'] } },
        natural_need_ms: natural_need_ms.round,
        cram_need_ms: cram_need_ms.round,
        required_rate: req_rate,
        pace_ratio_pct: pace_ratio_pct,
        slack_natural_ms: (window_ms - natural_need_ms).round,
        overflow_natural_ms: [0, (natural_need_ms - window_ms).round].max,
        overflow_cram_ms: [0, (cram_need_ms - window_ms).round].max,
        compress_units: compress_units,
        extend_need_ms: [0, (natural_need_ms - window_ms).round].max,
        breath_risk: breath_risk,
        avg_tight_gap_ms: avg_tight_gap&.round,
        breath_anchors_ms: cue['breath_anchors_ms'] || [],
        flaps: cue['flaps'] || [],
        status: status
      }
    end

    # 校验一组（相对基础窗口的）时间轴调整是否与邻句 / 音乐重拍冲突
    def check_adjustment(data, cue, lang_code, delta_start_ms, delta_end_ms)
      ds = delta_start_ms.to_i
      de = delta_end_ms.to_i
      cues = data['cues'].sort_by { |c| c['index'] }
      i = cues.index { |c| c['id'] == cue['id'] }
      prev_cue = i && i > 0 ? cues[i - 1] : nil
      next_cue = i && i < cues.length - 1 ? cues[i + 1] : nil

      base_s = cue['mouth_start_ms'].to_i
      base_e = cue['mouth_end_ms'].to_i
      s = base_s + ds
      e = base_e + de

      conflicts = []

      if prev_cue
        prev_ov = (prev_cue['translations'][lang_code] || {})['timeline_override'] || {}
        prev_end = prev_cue['mouth_end_ms'].to_i + prev_ov['delta_end_ms'].to_i
        gap = s - prev_end
        if gap < MIN_GAP_MS
          conflicts << {
            type: 'overlap_prev', severity: 'block',
            message: "调整后起点 #{fmt_ms(s)} 与前一句 #{prev_cue['id']} 结束 #{fmt_ms(prev_end)} 的间隙仅 #{gap}ms，小于安全间隙 #{MIN_GAP_MS}ms",
            detail: { gap_ms: gap, boundary_ms: prev_end + MIN_GAP_MS }
          }
        end
      end

      if next_cue
        next_ov = (next_cue['translations'][lang_code] || {})['timeline_override'] || {}
        next_start = next_cue['mouth_start_ms'].to_i + next_ov['delta_start_ms'].to_i
        gap = next_start - e
        if gap < MIN_GAP_MS
          conflicts << {
            type: 'overlap_next', severity: 'block',
            message: "调整后终点 #{fmt_ms(e)} 与后一句 #{next_cue['id']} 起点 #{fmt_ms(next_start)} 的间隙仅 #{gap}ms，小于安全间隙 #{MIN_GAP_MS}ms",
            detail: { gap_ms: gap, boundary_ms: next_start - MIN_GAP_MS }
          }
        end
      end

      data['music_regions'].each do |m|
        (m['locked_beats_ms'] || []).each do |beat|
          if beat > base_e && beat <= e
            conflicts << {
              type: 'music_beat_end', severity: 'block',
              message: "向后延长会撞上 #{m['label']} 的锁定重拍 #{fmt_ms(beat)}（重拍与口型/剪辑点绑定）",
              detail: { beat_ms: beat, region_id: m['id'] }
            }
          end
          if beat < base_s && beat >= s
            conflicts << {
              type: 'music_beat_start', severity: 'block',
              message: "向前移动会撞上 #{m['label']} 的锁定重拍 #{fmt_ms(beat)}",
              detail: { beat_ms: beat, region_id: m['id'] }
            }
          end
        end
      end

      { ok: conflicts.empty?, conflicts: conflicts,
        start_ms: s, end_ms: e, window_ms: e - s,
        delta_start_ms: ds, delta_end_ms: de }
    end

    # 给出可选的时间轴方案（只生成“能恢复自然语速余量”的目标窗口）
    def propose(data, cue, lang_code, report)
      base_w = cue['mouth_end_ms'] - cue['mouth_start_ms']
      target_w = report[:natural_need_ms] + report[:profile][:lip_tolerance_ms]
      # 向上取整到 ROUND 粒度，确保建议窗口足以恢复自然语速 + 口型余量
      grow = [0, target_w - base_w].max
      grow = ((grow + ROUND - 1) / ROUND * ROUND)

      plans = []
      if grow.zero?
        plans << { strategy: 'none', label: '当前窗口已满足自然语速与口型余量',
                   delta_start_ms: 0, delta_end_ms: 0, grow_ms: 0,
                   check: check_adjustment(data, cue, lang_code, 0, 0) }
      else
        split_grow = (grow * 0.4 / ROUND).floor * ROUND
        candidates = [
          { strategy: 'extend_end', label: "仅向后延长 #{grow}ms（占用句后空隙）", ds: 0, de: grow },
          { strategy: 'shift_start', label: "仅向前移动起点 #{grow}ms（占用句前空隙）", ds: -grow, de: 0 },
          { strategy: 'split', label: "前后分摊：前移 #{split_grow}ms + 后延 #{grow - split_grow}ms",
            ds: -split_grow, de: grow - split_grow }
        ]
        candidates.each do |c|
          chk = check_adjustment(data, cue, lang_code, c[:ds], c[:de])
          plans << { strategy: c[:strategy], label: c[:label],
                     delta_start_ms: c[:ds], delta_end_ms: c[:de], grow_ms: grow,
                     check: chk, feasible: chk[:ok] }
        end
      end

      cues = data['cues'].sort_by { |c| c['index'] }
      i = cues.index { |c| c['id'] == cue['id'] }
      prev_cue = i && i > 0 ? cues[i - 1] : nil
      next_cue = i && i < cues.length - 1 ? cues[i + 1] : nil
      prev_end = prev_cue ? prev_cue['mouth_end_ms'] +
        ((prev_cue['translations'][lang_code] || {})['timeline_override'] || {})['delta_end_ms'].to_i : nil
      next_start = next_cue ? next_cue['mouth_start_ms'] +
        ((next_cue['translations'][lang_code] || {})['timeline_override'] || {})['delta_start_ms'].to_i : nil

      limits = {
        max_end_delta_ms: next_start ? next_start - MIN_GAP_MS - cue['mouth_end_ms'] : 4000,
        max_start_delta_ms: prev_end ? prev_end + MIN_GAP_MS - cue['mouth_start_ms'] : -4000
      }

      recommended = plans.find { |p| p[:feasible] } || plans.min_by { |p| p[:check][:conflicts].length }

      { target_window_ms: target_w, need_grow_ms: grow, plans: plans,
        recommended: recommended, limits: limits }
    end

    def fmt_ms(ms)
      ms = ms.to_i
      m = ms / 60_000
      s = (ms % 60_000) / 1000
      t = (ms % 1000) / 100
      format('%02d:%02d.%d', m, s, t)
    end
  end
end
