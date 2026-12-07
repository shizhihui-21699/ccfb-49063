#!/usr/bin/env ruby
# 引擎离线自检：不启动服务器，直接跑种子数据，打印每条 台词×语言 的贴合判定
# 用法：ruby scripts/check_engine.rb
# frozen_string_literal: true

require_relative '../lib/dubline/seed'
require_relative '../lib/dubline/presenter'

data = Dubline::Seed.build
state = Dubline::Presenter.state(data)

puts "== 统计 =="
require 'json'
puts JSON.pretty_generate(state['stats'].reject { |k, _| k == 'per_language' })
puts

puts "== 每条译文贴合度 =="
state['cues'].each do |cue|
  state['languages'].each do |lang|
    code = lang['code']
    tr = cue['translations'][code]
    f = tr['fit']
    dec = tr['decision'] ? tr['decision']['choice'] : '-'
    puts format(
      '%s %-6s %-8s units=%-3d win=%4d needNat=%4d needCram=%4d cap=%4.2f reqRate=%-5s ovfNat=%4d cut=%2d breath=%-5s dec=%s',
      cue['id'], code, f['status'], f['units'], f['window_ms'], f['natural_need_ms'],
      f['cram_need_ms'], f['cap_rate'], f['required_rate'].to_s, f['overflow_natural_ms'],
      f['compress_units'], f['breath_risk'].to_s, dec
    )
  end
end

puts
puts "== 时间轴方案（仅非 ok 或已有 override 的中文/西语重点） =="
state['cues'].each do |cue|
  %w[zh-CN es-ES].each do |code|
    tr = cue['translations'][code]
    p = tr['proposal']
    rec = p['recommended']
    puts "#{cue['id']}/#{code}: grow=#{p['need_grow_ms']} recommended=#{rec&.dig('strategy')} " \
         "ds=#{rec&.dig('delta_start_ms')} de=#{rec&.dig('delta_end_ms')} feasible=#{rec&.dig('feasible')} " \
         "conflicts=#{rec['check']['conflicts'].length}"
  end
end

puts
puts "== 补录衔接报告（非 continuous） =="
state['takes'].each do |t|
  c = t['continuity']
  next if c['verdict'] == 'continuous'
  puts "#{t['id']} (#{t['actor']}) verdict=#{c['verdict']}"
  c['metrics'].each { |m| puts "   - #{m['label']}: #{m['message']}" }
  c['suggestions'].each { |s| puts "   * #{s}" }
end
