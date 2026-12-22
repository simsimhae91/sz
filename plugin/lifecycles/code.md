# code
일반 소프트웨어를 구현하는 절차
runs: 도구 하나의 첫 코어를 spike, spec, build 로 끝까지 만듦 (2026-12-09)

## spike
goal: 기술 불확실성과 대안 비교를 실행 코드로 검증한 기록이 .sz/spike.md 와 그 옆에 있다. 검증할 불확실성이 없으면 이 단계는 비워 둔다
artifact: .sz/spike.md, .sz/spike/**
must:
- ask: 주인이 스파이크 기록을 보고 기술 방향과 범위를 정했다
done:
- judge: 핵심 대안들을 같은 조건에서 실제로 돌려 비교했고, 선택의 근거가 수치와 실행 출력으로 남아 있다
refs: refs/owner.md, refs/tools.md, refs/code.md

## spec
goal: 입출력 계약, 스키마, 인터페이스, 오류와 종료 코드, 이번에 만들지 않는 범위가 만드는 쪽이 따로 정할 것이 남지 않을 만큼 .sz/spec.md 와 그 옆 부분들에 정리돼 있다
artifact: .sz/spec.md, .sz/spec/**
must:
- judge: 목록과 부분들만 받은, 만들지 않은 사람이 이 결과물을 만든다고 할 때, 핵심 계약과 인터페이스와 데이터 모델 가운데 스스로 정해야 하는 것이 없다
  on: .sz/spec.md, .sz/spec/**
- judge: 부분들이 서로 어긋나지 않는다: 같은 것을 두 부분이 다르게 말하지 않고, 같은 이름과 단위로 맞는다
  on: .sz/spec.md, .sz/spec/**
- ask: 주인이 목록을 보고 이대로 구현하라고 했다
  on: .sz/spec.md
done:
- judge: 부분마다 결과물에서 참인지 거짓인지 확인할 수 있는 기준이 적혀 있고, 바람이나 방침만 적힌 부분이 없다
refs: refs/owner.md, refs/tools.md, refs/code.md

## build
goal: 명세의 목록에 있는 것 전부가 이 폴더에서 실제로 돌아가고, 실행 검증한 기록이 있다
artifact: **
<!-- .gitignore 에 든 빌드 산출물까지 버전에 포함하려면 .sz/build-outputs 에 한 줄에 경로 glob 하나씩 선언한다 -->
must:
- judge: 만들지 않은 사람이 임시 사본에서 공개 인터페이스와 핵심 흐름을 직접 실행하고 자동 테스트 명령을 돌려 통과함을 확인했다
- judge: 임시 채움 구현이나 특정 표본에만 맞춘 하드코딩이 남아 있지 않다
- judge: 명세와 공개 동작과 계약이 양쪽으로 같다: 명세의 모든 계약과 항목이 결과물에 그대로 있고, 결과물이 내보내는 공개 동작은 모두 명세에 있다
  on: **, .sz/spec.md, .sz/spec/**
done:
- judge: 변경 전후나 대안과 같은 조건에서 실제로 돌려 본 실측 비교가 수치와 출력으로 남아 있다
refs: refs/owner.md, refs/tools.md, refs/code.md, refs/checks.md
