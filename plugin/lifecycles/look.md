# look
이미 있는 화면의 룩과 분위기를 레퍼런스와 나란히 비교해 깎은 버전: 고른 시안을 본 작업물에 반영한 것까지. 주인이 시킬 때만 한다.
runs: 없음

## target
goal: 목표 레퍼런스, 현재 화면, 바꿀 방향과 비교 기준이 한 장에 정리돼 있다
artifact: .sz/look/target.md
done:
- ask: 주인이 목표 방향과 비교 기준을 확인했다
  on: .sz/look/target.md
refs: refs/owner.md, refs/tools.md

## variants
goal: 같은 조건으로 비교할 수 있는 둘 이상의 변주 시안이 수정 전 원본과 나란히 놓여 있다
artifact: .sz/look/variants/**
must:
- judge: 수정 전 원본과 둘 이상의 변주 시안이 같은 화면, 크기, 조건에서 비교 가능하게 한곳에 정리돼 있다
done:
- ask: 주인이 비교 시안을 보고 다음 방향이나 고른 후보를 밝혔다
refs: refs/owner.md, refs/tools.md

## apply
goal: 주인이 고른 시안의 기준이 본 작업물에 일관되게 반영돼 있고, 기존 실행과 검사가 깨지지 않았다
artifact: **, !.sz/look/**
must:
- judge: 주인이 고른 시안의 기준이 본 작업물에 빠짐없이 반영돼 있다
done:
- judge: 바꾸기 전에 통과하던 검사가 그대로 통과한다
- ask: 주인이 반영된 결과를 보고 목표와 같다고 했다
refs: refs/owner.md, refs/tools.md
