# improve
이미 있는 것을 고친 버전: 바꾸기 전과 후를 같은 잣대로 잰 결과와, 남길지 되돌릴지의 결정까지. 주인이 시킬 때만 한다.
runs: 이 플러그인을 지도부터 조치까지 한 번 고침 (2026-12-07)

## map
goal: 무엇인지, 어떻게 켜고 보고 조작하는지, 이미 있는 검사와 그 명령, 어디서 돌고 무엇을 저장하는지, 오류와 사용이 어디서 보이는지, 이 저장소의 규칙, 모르는 것이 적혀 있다
artifact: .sz/map.md
done:
- judge: 적힌 명령은 이 폴더에서 적힌 그대로 돌거나, 돌려 보지 못했다고 표시돼 있다
- judge: 스크립트와 검사가 저장소 밖이나 진짜 데이터에 쓰는 곳이 있으면 적혀 있다
refs: refs/improve-facts.md

## plan
goal: 무엇이 지금 어떤지, 무엇을 바꾸는지, 끝나면 무엇이 참인지와 그것을 무엇으로 다시 재는지가 한 장에 있다
artifact: .sz/improve/plan.md
done:
- judge: 지금 상태가 잰 값, 그림 경로, 실행 기록이나 날짜가 붙은 주인의 말로 적혀 있다
- judge: 끝나면 참인 것마다 다시 잴 방법이 적혀 있다
- judge: 주인의 말은 친 그대로 인용돼 있고, 주인이 하지 않은 말은 제안이나 요약으로 표시돼 있다
refs: refs/owner.md, refs/improve-facts.md

## do
goal: 계획한 변경이 작업물에 들어가 있다
artifact: **
done:
- judge: 계획에 없는 변경이 섞여 있지 않다
- judge: 브리프나 주인이 승인한 모습과 달라진 곳이 있으면 어느 줄을 왜 바꿨는지 적혀 있다
refs: refs/owner.md, refs/checks.md

## check
goal: 끝나면 참이라고 한 것마다 바꾼 뒤에 잰 값이 바꾸기 전 값 옆에 있다
artifact: .sz/improve/check.md
must:
- judge: 계획이 정한 잣대마다 바꾼 뒤 실제로 잰 값이 있거나, '확인 못 함'과 그 이유가 적혀 있다
done:
- judge: 바꾸기 전과 후를 같은 상태, 같은 크기, 같은 방법으로 쟀고, 다른 점이 있으면 적혀 있다
- judge: 바꾸기 전에 통과하던 검사가 그대로 통과한다
- ask: 주인이 바꾸기 전과 후를 나란히 보고 판단했다
refs: refs/improve-facts.md, refs/checks.md

## act
goal: 무엇을 남기고, 무엇을 되돌리고, 무엇을 다음 일로 넘기는지와, 이번 일이 가르쳐 준 것 중 앞으로도 지킬 것이 적혀 있다
artifact: .sz/improve/act.md
done:
- judge: 목표에 못 미친 변경은 되돌렸거나 남긴 이유가 적혀 있다
- judge: 앞으로도 지킬 것은 근거(실행 기록이나 날짜가 붙은 주인의 말)와 함께 적혀 있고, 한 번의 결과나 한 번의 선호를 계속 지킬 규칙으로 올리지 않았다
refs: refs/owner.md, refs/improve-facts.md
