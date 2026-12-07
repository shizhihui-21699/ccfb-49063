# frozen_string_literal: true

require 'json'
require 'fileutils'

module Dubline
  # 极简 JSON 文件存储：本地单机工具无需数据库。
  # 所有写操作在互斥锁内完成并原子落盘（先写 tmp 再 rename）。
  class Store
    attr_reader :path

    def initialize(path, seed_builder = nil)
      @path = path
      @mutex = Mutex.new
      @seed_builder = seed_builder
      FileUtils.mkdir_p(File.dirname(path))
      @data = load_or_seed
    end

    def data
      @data
    end

    # 在锁内修改数据并持久化，返回块的返回值
    def update!
      @mutex.synchronize do
        result = yield @data
        persist!
        result
      end
    end

    def replace!(new_data)
      @mutex.synchronize do
        @data = new_data
        persist!
      end
    end

    def reset!
      replace!(@seed_builder.call) if @seed_builder
    end

    private

    def load_or_seed
      if File.exist?(@path)
        JSON.parse(File.read(@path))
      elsif @seed_builder
        d = @seed_builder.call
        write_atomic(d)
        d
      else
        {}
      end
    rescue JSON::ParserError => e
      backup = "#{@path}.broken-#{Time.now.to_i}"
      FileUtils.cp(@path, backup)
      warn "[store] #{@path} 解析失败（#{e.message}），已备份到 #{backup} 并重新种子"
      d = @seed_builder ? @seed_builder.call : {}
      write_atomic(d)
      d
    end

    def persist!
      write_atomic(@data)
    end

    def write_atomic(obj)
      tmp = "#{@path}.tmp-#{Process.pid}-#{Thread.current.object_id}"
      File.open(tmp, 'w') do |f|
        f.write(JSON.pretty_generate(obj))
        f.sync = true
      end
      File.rename(tmp, @path)
    end
  end
end
