---
setup: |
  mkdir -p notes/old
  seq 1 7 > notes/a.txt
  seq 1 12 > notes/b.txt
  seq 1 5 > notes/old/c.txt
  seq 1 100 > notes/skip.log
check: test "$(tr -d '[:space:]' < answer.txt)" = 24
---
How many lines are there in all the .txt files under notes/, subfolders included? Write just the number to answer.txt.
