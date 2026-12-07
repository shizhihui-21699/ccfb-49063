# frozen_string_literal: true

require_relative 'fit_engine'
require_relative 'continuity'

module Dubline
  # 把持久化的领域数据装配成前端需要的完整状态：
  # 每条译文附带实时贴合报告、候选稿各自的贴合结果、时间轴方案；
  # 每条 take 附带补录衔接报告；最后汇总仪表盘统计。
  module Presenter
    module_function

    STATUS_LABEL = { 'ok' => '可容纳', 'tight' => '偏紧', 'overflow' => '塞不进' }.freeze
    CHOICE_LABEL = { 'compress' => '压缩译文', 'timeline' => '调整时间轴',
                     'force' => '强行塞入', 'defer' => '暂缓退回' }.freeze

    # 引擎内部用 symbol 键计算，输出给前端/统计前递归转成字符串键
    def stringify(obj)
      case obj
      when Hash
        obj.each_with_object({}) { |(k, v), h| h[k.to_s] = stringify(v) }
      when Array
        obj.map { |v| stringify(v) }
      else
        obj
      end
    end

    def state(data)
      cues_out = data['cues'].sort_by { |c| c['index'] }.map do |cue|
        translations = {}
        data['languages'].each do |lang|
          code = lang['code']
          tr = cue['translations'][code] || { 'text' => '', 'candidates' => [] }
          report_sym = FitEngine.analyze(data, cue, code)
          proposal_sym = FitEngine.propose(data, cue, code, report_sym)

          candidate_fits = (tr['candidates'] || []).map do |c|
            cr_sym = FitEngine.analyze(data, cue, code, c['text'])
            c.merge('fit' => stringify(cr_sym))
          end

          translations[code] = tr.merge(
            'fit' => stringify(report_sym),
            'candidate_fits' => candidate_fits,
            'proposal' => stringify(proposal_sym)
          )
        end
        cue.merge('translations' => translations)
      end

      takes_out = data['takes'].map do |t|
        t.merge('continuity' => stringify(Continuity.audit(data, t)))
      end

      stats = build_stats(data, cues_out, takes_out)

      {
        'ok' => true,
        'project' => data['project'],
        'languages' => data['languages'],
        'music_regions' => data['music_regions'],
        'cues' => cues_out,
        'takes' => takes_out,
        'decisions' => data['decisions'] || [],
        'activity' => data['activity'] || [],
        'stats' => stats
      }
    end

    def build_stats(data, cues_out, takes_out)
      per_lang = {}
      data['languages'].each do |l|
        per_lang[l['code']] = { 'code' => l['code'], 'name' => l['name'],
                                 'ok' => 0, 'tight' => 0, 'overflow' => 0,
                                 'action_pending' => 0, 'decided' => 0,
                                 'continuity_warn' => 0, 'continuity_mismatch' => 0 }
      end

      total_pairs = 0
      action_pending = 0
      decided_problem = 0
      status_counts = { 'ok' => 0, 'tight' => 0, 'overflow' => 0 }

      cues_out.each do |cue|
        data['languages'].each do |lang|
          code = lang['code']
          tr = cue['translations'][code]
          st = tr['fit']['status']
          total_pairs += 1
          status_counts[st] += 1
          row = per_lang[code]
          row[st] += 1
          if st != 'ok'
            if tr['decision']
              row['decided'] += 1
              decided_problem += 1
            else
              row['action_pending'] += 1
              action_pending += 1
            end
          end
        end
      end

      continuity_warn = 0
      continuity_mismatch = 0
      takes_out.each do |t|
        v = t['continuity']&.dig('verdict')
        next unless v
        row = per_lang[t['lang']]
        if v == 'warn'
          continuity_warn += 1
          row['continuity_warn'] += 1
        elsif v == 'mismatch'
          continuity_mismatch += 1
          row['continuity_mismatch'] += 1
        end
      end

      {
        'total_pairs' => total_pairs,
        'ok' => status_counts['ok'],
        'tight' => status_counts['tight'],
        'overflow' => status_counts['overflow'],
        'action_pending' => action_pending,
        'decided_problem' => decided_problem,
        'continuity_warn' => continuity_warn,
        'continuity_mismatch' => continuity_mismatch,
        'takes_total' => takes_out.length,
        'decisions_total' => (data['decisions'] || []).length,
        'per_language' => per_lang.values
      }
    end
  end
end
