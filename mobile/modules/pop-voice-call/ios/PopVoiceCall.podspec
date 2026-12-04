require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'PopVoiceCall'
  s.version        = package['version']
  s.summary        = 'iOS lock-screen full-duplex voice call engine for PopAgent'
  s.description    = 'AVAudioSession playAndRecord keepalive, AVAudioEngine RMS VAD, SFSpeechRecognizer, AVAudioPlayer/AVSpeechSynthesizer TTS, and MPNowPlaying/AirPods controls.'
  s.license        = 'MIT'
  s.author         = 'PopAgent'
  s.homepage       = 'https://pop.xs25.cn'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.9'
  s.source         = { :git => 'https://github.com/duzhenxun/pop-agent.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation', 'Speech', 'MediaPlayer', 'UIKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
