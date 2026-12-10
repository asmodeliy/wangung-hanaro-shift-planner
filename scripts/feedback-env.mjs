// 이 컴퓨터의 AgentMail 설정 파일 (저장소 밖).
import { homedir } from 'node:os'
import { join } from 'node:path'

export const localEnvFile = join(homedir(), '.config', 'wangung-feedback.env')
