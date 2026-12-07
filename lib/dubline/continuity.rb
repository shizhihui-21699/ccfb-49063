# frozen_string_literal: true

require 'time'

# 补录衔接分析
#
# 演员补录某一句时，必须与同一语言轨上“前一句 / 后一句”已经录好的
# 音量（积分响度 LUFS 近似）和语速（发音单位/秒）衔接，不能听着突兀。
#
#   响度差 |ΔLU| >= 1.5  -> warn；>= 2.5 -> mismatch
#   语速差 |Δ%|  >= 8%   -> warn；>= 15% -> mismatch
#
# 同时与该句上一条已采用录音（同一译文的旧 take）对照。
module Dubline
  module Continuity
    LU_WARN = 1.5
    LU_BAD = 2.5
    PACE_WARN_PCT = 8.0
    PACE_BAD_PCT = 15.0

    module_function

    def round1(x)
      x.nil? ? nil : x.round(1)
    end

    # 计算一条 take 相对于前后相邻 cue 已采用 take 的衔接报告
    def audit(data, take)
      cue = data['cues'].find { |c| c['id'] == take['cue_id'] }
      return nil unless cue

      lang = take['lang']
      cues = data['cues'].sort_by { |c| c['index'] }
      idx = cues.index { |c| c['id'] == cue['id'] }
      neighbor_cues = []
      neighbor_cues << cues[idx - 1] if idx && idx > 0
      neighbor_cues << cues[idx + 1] if idx && idx < cues.length - 1

      refs = []
      neighbor_cues.each do |nc|
        active = data['takes']
                  .select { |t| t['cue_id'] == nc['id'] && t['lang'] == lang && t['active'] }
                  .max_by { |t| t['recorded_at'].to_s }
        refs << active if active
      end

      # 同句上一条采用录音（补录前后的自我对照）
      own_prev = data['takes']
                 .select { |t| t['cue_id'] == cue['id'] && t['lang'] == lang && t['active'] && t['id'] != take['id'] }
                 .max_by { |t| t['recorded_at'].to_s }

      metrics = []
      suggestions = []
      worst = 'continuous'

      if refs.any?
        ref_lufs = refs.map { |t| t['lufs'].to_f }.sum / refs.length
        ref_pace = refs.map { |t| t['pace_units_per_s'].to_f }.sum / refs.length

        if take['lufs']
          d_lu = take['lufs'].to_f - ref_lufs
          sev = if d_lu.abs >= LU_BAD then 'mismatch'
                elsif d_lu.abs >= LU_WARN then 'warn'
                else 'ok'
                end
          worst = escalate(worst, sev)
          gain = (ref_lufs - take['lufs'].to_f).round(1)
          metrics << {
            key: 'loudness', label: '积分响度',
            current: round1(take['lufs']), reference: round1(ref_lufs),
            delta: round1(d_lu), unit: 'LU', severity: sev,
            message: if sev == 'ok'
                       "响度与前后句均值 #{round1(ref_lufs)} LUFS 基本一致（Δ #{round1(d_lu)}）"
                     elsif d_lu < 0
                       "补录偏轻 #{d_lu.round(1)} LU：前后已录句均值 #{round1(ref_lufs)} LUFS，建议在 DAW 中增益约 +#{gain} dB 后再听衔接"
                     else
                       "补录偏响 #{d_lu.round(1)} LU：前后已录句均值 #{round1(ref_lufs)} LUFS，建议衰减约 #{gain.abs} dB"
                     end
          }
          suggestions << "响度对齐：建议增益 #{gain >= 0 ? '+' : ''}#{gain} dB（目标 #{round1(ref_lufs)} LUFS）" if sev != 'ok'
        end

        if take['pace_units_per_s']
          cur_pace = take['pace_units_per_s'].to_f
          d_pct = (cur_pace / ref_pace - 1.0) * 100.0
          sev = if d_pct.abs >= PACE_BAD_PCT then 'mismatch'
                elsif d_pct.abs >= PACE_WARN_PCT then 'warn'
                else 'ok'
                end
          worst = escalate(worst, sev)
          target_pace = ref_pace.round(2)
          factor = (ref_pace / cur_pace).round(2)
          metrics << {
            key: 'pace', label: '语速',
            current: cur_pace.round(2), reference: ref_pace.round(2),
            delta_pct: d_pct.round(1), unit: '单位/秒', severity: sev,
            message: if sev == 'ok'
                       "语速 #{cur_pace.round(2)} 单位/秒，与前后句均值 #{ref_pace.round(2)} 接近（#{d_pct >= 0 ? '+' : ''}#{d_pct.round(1)}%）"
                     elsif d_pct > 0
                       "补录语速偏快 #{d_pct.round(1)}%（当前 #{cur_pace.round(2)}，前后均值 #{ref_pace.round(2)}），建议放慢至约 #{target_pace} 单位/秒，即时长拉长约 #{(((1 / factor) - 1) * 100).to_i}%"
                     else
                       "补录语速偏慢 #{d_pct.round(1)}%（当前 #{cur_pace.round(2)}，前后均值 #{ref_pace.round(2)}），建议加快至约 #{target_pace} 单位/秒"
                     end
          }
          suggestions << "语速衔接：按约 #{factor}× 速度处理（目标 #{target_pace} 单位/秒）" if sev != 'ok'
        end
      end

      if own_prev && take['lufs'] && own_prev['lufs']
        d = take['lufs'].to_f - own_prev['lufs'].to_f
        if d.abs >= LU_WARN
          suggestions << "与本句旧采用录音 #{own_prev['id']} 响度差 #{d.round(1)} LU（旧版 #{own_prev['lufs']}），注意同一角色音色/距离感"
        end
      end

      {
        take_id: take['id'], cue_id: cue['id'], lang: lang,
        verdict: worst,
        neighbor_take_ids: refs.map { |t| t['id'] },
        own_previous_take_id: own_prev&.fetch('id', nil),
        metrics: metrics,
        suggestions: suggestions,
        checked_at: Time.now.iso8601
      }
    end

    # 全量审计：返回 take_id -> report
    def audit_all(data)
      data['takes'].map { |t| [t['id'], audit(data, t)] }.to_h
    end

    def escalate(current, candidate)
      rank = { 'continuous' => 0, 'warn' => 1, 'mismatch' => 2 }
      (rank[candidate] || 0) > (rank[current] || 0) ? candidate : current
    end
  end
end
