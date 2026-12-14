package plugin

import "sync"

const (
	// bound simultaneous long requests while allowing one user to work in several tabs.
	processChatLimit = 8
	userChatLimit    = 2
)

var processChats = chatAdmission{processLimit: processChatLimit, userLimit: userChatLimit}

type chatAdmission struct {
	mu           sync.Mutex
	active       int
	users        map[string]int
	processLimit int
	userLimit    int
}

func (a *chatAdmission) tryAcquire(login string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.active >= a.processLimit || a.users[login] >= a.userLimit {
		return false
	}
	if a.users == nil {
		a.users = make(map[string]int)
	}
	a.active++
	a.users[login]++
	return true
}

func (a *chatAdmission) release(login string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.active--
	a.users[login]--
	if a.users[login] == 0 {
		delete(a.users, login)
	}
}
