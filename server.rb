#!/usr/bin/env ruby
# frozen_string_literal: true

# 配音时间轴校对工具 —— Ruby (WEBrick 标准库，零 gem 依赖) 后端。
# 启动：ruby server.rb   （默认 http://127.0.0.1:4567，可用 PORT=xxxx 覆盖）

require 'webrick'
require 'json'
require 'time'
require 'uri'

require_relative 'lib/dubline/store'
require_relative 'lib/dubline/seed'
require_relative 'lib/dubline/fit_engine'
require_relative 'lib/dubline/continuity'
require_relative 'lib/dubline/presenter'

ROOT = File.expand_path(File.dirname(__FILE__))
PUBLIC_DIR = File.join(ROOT, 'public')
DATA_FILE = File.join(ROOT, 'data', 'studio.json')
PORT = ENV['PORT'] ? ENV['PORT'].to_i : 4567
BIND = ENV['HOST'] || '127.0.0.1'

store = Dubline::Store.new(DATA_FILE, -> { Dubline::Seed.build })

MIME = {
  '.html' => 'text/html; charset=utf-8',
  '.css' => 'text/css; charset=utf-8',
  '.js' => 'application/javascript; charset=utf-8',
  '.json' => 'application/json; charset=utf-8',
  '.svg' => 'image/svg+xml',
  '.png' => 'image/png',
  '.jpg' => 'image/jpeg',
  '.ico' => 'image/x-icon',
  '.woff2' => 'font/woff2'
}.freeze

def write_json(res, obj, code = 200)
  res.status = code
  res['Content-Type'] = 'application/json; charset=utf-8'
  res['Cache-Control'] = 'no-store'
  res.body = JSON.generate(obj)
end

def parse_body(req)
  raw = req.body.to_s
  return {} if raw.strip.empty?
  JSON.parse(raw)
rescue JSON::ParserError => e
  raise ArgumentError, "请求体不是合法 JSON：#{e.message}"
end

def find_cue(data, cue_id)
  data['cues'].find { |c| c['id'] == cue_id } || raise(KeyError, "台词不存在：#{cue_id}")
end

def find_take(data, take_id)
  data['takes'].find { |t| t['id'] == take_id } || raise(KeyError, "录音不存在：#{take_id}")
end

def choice_label(choice)
  Dubline::Presenter::CHOICE_LABEL[choice] || choice
end

# ---------------- API 路由分发 ----------------

def handle_api(req, res, store)
  path = req.path.sub(%r{\A/api}, '')
  method = req.request_method

  if method == 'GET' && path == '/state'
    write_json(res, Dubline::Presenter.state(store.data))

  elsif method == 'POST' && path == '/reset'
    store.reset!
    write_json(res, Dubline::Presenter.state(store.data))

  elsif method == 'POST' && path == '/fit'
    p = parse_body(req)
    cue = find_cue(store.data, p['cue_id'])
    raise ArgumentError, '缺少 lang' if p['lang'].to_s.empty?
    report = Dubline::FitEngine.analyze(store.data, cue, p['lang'], p['text'])
    write_json(res, { 'ok' => true, 'fit' => report })

  elsif method == 'POST' && path == '/timeline/check'
    p = parse_body(req)
    cue = find_cue(store.data, p['cue_id'])
    chk = Dubline::FitEngine.check_adjustment(
      store.data, cue, p['lang'], p['delta_start_ms'] || 0, p['delta_end_ms'] || 0
    )
    # 信封 ok 表示请求成功；chk.ok 才表示调整是否无冲突
    write_json(res, { 'ok' => true, 'check' => chk })

  elsif method == 'POST' && path == '/translations'
    p = parse_body(req)
    store.update! do |data|
      cue = find_cue(data, p['cue_id'])
      tr = cue['translations'][p['lang']] ||= { 'text' => '', 'candidates' => [] }
      tr['text'] = p['text'].to_s
      # 译文被直接改写后，旧决策对应的文本已变化，回到待决策状态（决策记录仍在 decisions 审计流）
      tr.delete('decision')
      data['activity'] << {
        'at' => Time.now.iso8601, 'type' => 'translation',
        'message' => "译文编辑：#{cue['id']}/#{p['lang']} 已保存新稿，等待导演复核"
      }
    end
    write_json(res, { 'ok' => true })

  elsif method == 'POST' && path == '/decisions'
    handle_decision(req, res, store)

  elsif method == 'POST' && path == '/timeline/reset'
    p = parse_body(req)
    store.update! do |data|
      cue = find_cue(data, p['cue_id'])
      tr = cue['translations'][p['lang']] ||= {}
      tr.delete('timeline_override')
      tr.delete('decision')
      data['activity'] << { 'at' => Time.now.iso8601, 'type' => 'timeline',
                            'message' => "已撤销 #{cue['id']}/#{p['lang']} 的时间轴调整，恢复片方基础窗口" }
    end
    write_json(res, { 'ok' => true })

  elsif method == 'POST' && path == '/takes'
    handle_create_take(req, res, store)

  elsif method == 'POST' && path =~ %r{\A/takes/([^/]+)/activate\z}
    take_id = Regexp.last_match(1)
    store.update! do |data|
      take = find_take(data, take_id)
      data['takes'].each do |t|
        t['active'] = false if t['cue_id'] == take['cue_id'] && t['lang'] == take['lang']
      end
      take['active'] = true
      data['activity'] << { 'at' => Time.now.iso8601, 'type' => 'recording',
                            'message' => "已采用录音 #{take_id}（#{take['actor']} · #{take['label']}）作为 #{take['cue_id']}/#{take['lang']} 当前版本" }
    end
    write_json(res, { 'ok' => true })

  elsif method == 'POST' && path =~ %r{\A/takes/([^/]+)/delete\z}
    take_id = Regexp.last_match(1)
    store.update! do |data|
      find_take(data, take_id)
      data['takes'].reject! { |t| t['id'] == take_id }
    end
    write_json(res, { 'ok' => true })

  else
    write_json(res, { 'ok' => false, 'error' => "未知 API：#{method} #{path}" }, 404)
  end
rescue KeyError => e
  write_json(res, { 'ok' => false, 'error' => e.message }, 404)
rescue ArgumentError => e
  write_json(res, { 'ok' => false, 'error' => e.message }, 400)
end

def handle_decision(req, res, store)
  p = parse_body(req)
  cue_id = p['cue_id']
  lang = p['lang']
  choice = p['choice']
  raise ArgumentError, 'choice 必须是 compress/timeline/force/defer' unless
    %w[compress timeline force defer].include?(choice)

  # 时间轴决策先做冲突校验（只读，不产生写入）
  timeline_payload = nil
  if choice == 'timeline'
    tl = p['timeline'] || {}
    cue0 = find_cue(store.data, cue_id)
    chk = Dubline::FitEngine.check_adjustment(
      store.data, cue0, lang, tl['delta_start_ms'] || 0, tl['delta_end_ms'] || 0
    )
    unless chk[:ok]
      write_json(res, { 'ok' => false, 'error' => '时间轴调整存在冲突', 'conflicts' => chk[:conflicts] }, 422)
      return
    end
    timeline_payload = { 'delta_start_ms' => chk[:delta_start_ms], 'delta_end_ms' => chk[:delta_end_ms] }
  end

  record = nil
  store.update! do |data|
    cue = find_cue(data, cue_id)
    tr = cue['translations'][lang] ||= { 'text' => '', 'candidates' => [] }
    seq = data['decisions'].map { |d| d['id'][1..].to_i }.max.to_i + 1
    record = {
      'id' => format('D%02d', seq), 'at' => Time.now.iso8601,
      'cue_id' => cue_id, 'lang' => lang, 'choice' => choice,
      'director' => p['director'].to_s.strip.empty? ? '沈砚' : p['director'].to_s.strip,
      'note' => p['note'].to_s
    }

    case choice
    when 'compress'
      cand_id = p['candidate_id']
      text = p['text']
      if cand_id && !cand_id.to_s.empty?
        cand = (tr['candidates'] || []).find { |c| c['id'] == cand_id }
        raise ArgumentError, "候选稿不存在：#{cand_id}" unless cand
        tr['text'] = cand['text']
        record['candidate_id'] = cand_id
      elsif text && !text.to_s.strip.empty?
        tr['text'] = text.to_s
        cid = "c-director-#{Time.now.to_i}"
        tr['candidates'] ||= []
        tr['candidates'] << { 'id' => cid, 'label' => '导演定稿', 'text' => text.to_s,
                              'note' => '决策时在编辑器中定稿' }
        record['candidate_id'] = cid
      else
        raise ArgumentError, '压缩决策需要 candidate_id 或 text'
      end
      tr['risk_accepted'] = false

    when 'timeline'
      tr['timeline_override'] = timeline_payload
      record['timeline'] = timeline_payload

    when 'force'
      tr['risk_accepted'] = true

    when 'defer'
      # 仅记录，不改动文本/时间轴
    end

    tr['decision'] = record
    data['decisions'] << record
    data['activity'] << {
      'at' => record['at'], 'type' => 'decision',
      'message' => "#{record['director']} 对 #{cue_id}/#{lang} 作出决策：#{choice_label(choice)}" +
                   (record['note'].empty? ? '' : "（#{record['note']}）")
    }
  end
  write_json(res, { 'ok' => true, 'decision' => record })
end

def handle_create_take(req, res, store)
  p = parse_body(req)
  raise ArgumentError, '缺少 cue_id' if p['cue_id'].to_s.empty?
  raise ArgumentError, '缺少 lang' if p['lang'].to_s.empty?

  take = nil
  report = nil
  store.update! do |data|
    cue = find_cue(data, p['cue_id'])
    profile = data['languages'].find { |l| l['code'] == p['lang'] }
    duration = p['duration_ms'].to_i
    pace = p['pace_units_per_s']
    if pace.nil? || pace.to_f.zero?
      text = cue['translations'][p['lang']]&.fetch('text', '')
      units = profile ? Dubline::FitEngine.count_units(profile, text) : text.length
      pace = duration.positive? ? (units / (duration / 1000.0)).round(2) : 0
    end
    seq = data['takes'].length + 1
    take = {
      'id' => "T-#{p['cue_id']}-#{p['lang']}-#{format('%02d', seq)}",
      'cue_id' => p['cue_id'], 'lang' => p['lang'],
      'actor' => p['actor'].to_s.strip.empty? ? '未知演员' : p['actor'].to_s.strip,
      'label' => p['label'].to_s.strip.empty? ? '补录' : p['label'].to_s.strip,
      'recorded_at' => Time.now.iso8601,
      'duration_ms' => duration,
      'peak_db' => p['peak_db']&.to_f,
      'rms_db' => p['rms_db']&.to_f,
      'lufs' => p['lufs']&.to_f,
      'pace_units_per_s' => pace.to_f,
      'peaks' => Array(p['peaks']).map { |x| x.to_f.clamp(0.0, 1.0) },
      'source' => 'upload', 'active' => false,
      'note' => p['note'].to_s
    }
    take.delete('note') if take['note'].empty?
    data['takes'] << take
    data['activity'] << { 'at' => take['recorded_at'], 'type' => 'recording',
                          'message' => "#{take['actor']} 提交 #{p['cue_id']}/#{p['lang']} 补录「#{take['label']}」，等待衔接校验" }
    report = Dubline::Continuity.audit(data, take)
  end
  write_json(res, { 'ok' => true, 'take' => take.merge('continuity' => report) })
end

# ---------------- 静态文件 ----------------

def serve_static(req, res)
  rel = req.path == '/' ? 'index.html' : req.path.sub(%r{^/}, '')
  rel = URI::DEFAULT_PARSER.unescape(rel) if rel.include?('%')
  file = File.expand_path(File.join(PUBLIC_DIR, rel))
  unless file == PUBLIC_DIR || file.start_with?(PUBLIC_DIR + File::SEPARATOR)
    res.status = 403
    res.body = 'Forbidden'
    return
  end
  file = File.join(file, 'index.html') if File.directory?(file)
  unless File.file?(file)
    res.status = 404
    res['Content-Type'] = 'text/plain; charset=utf-8'
    res.body = 'Not Found'
    return
  end
  ext = File.extname(file).downcase
  res['Content-Type'] = MIME[ext] || 'application/octet-stream'
  res['Cache-Control'] = ext == '.html' ? 'no-store' : 'public, max-age=30'
  res.body = File.binread(file)
end

server = WEBrick::HTTPServer.new(
  Port: PORT,
  BindAddress: BIND,
  Logger: WEBrick::Log.new($stderr, WEBrick::Log::WARN),
  AccessLog: []
)

server.mount_proc '/' do |req, res|
  if req.path.start_with?('/api/')
    handle_api(req, res, store)
  else
    serve_static(req, res)
  end
end

trap('INT') { server.shutdown }
trap('TERM') { server.shutdown }

puts "============================================================"
puts " 配音时间轴校对工具 Dubline QC"
puts " 后端: Ruby #{RUBY_VERSION} + WEBrick (零 gem 依赖)"
puts " 地址: http://#{BIND}:#{PORT}"
puts " 数据: #{DATA_FILE}"
puts "============================================================"
server.start
