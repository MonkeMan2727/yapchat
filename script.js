class ChatSocket {
    constructor(url) {
        this.url = url;
        this.ws = null;
        this.connected = false;
        this.handlers = new Map();
        this.callbacks = new Map();
        this.reconnectTimer = null;
        this.reconnectDelay = 1000;
        this.connect();
    }

    connect() {
        this.ws = new WebSocket(this.url);

        this.ws.addEventListener("open", () => {
            this.connected = true;
            this.reconnectDelay = 1000;
            this.dispatch("connect");
        });

        this.ws.addEventListener("message", event => {
            let packet;

            try {
                packet = JSON.parse(event.data);
            } catch {
                return;
            }

            if (packet.event === "reply") {
                const pending = this.callbacks.get(packet.replyId);

                if (pending) {
                    clearTimeout(pending.timer);
                    this.callbacks.delete(packet.replyId);
                    pending.callback(packet.data);
                }

                return;
            }

            this.dispatch(packet.event, packet.data);
        });

        this.ws.addEventListener("close", () => {
            this.connected = false;

            for (const [id, pending] of this.callbacks) {
                clearTimeout(pending.timer);
                this.callbacks.delete(id);

                if (pending.event === "history") {
                    pending.callback([]);
                } else if (pending.event !== "authenticate") {
                    pending.callback({ error: "Connection lost." });
                }
            }

            this.dispatch("disconnect");

            clearTimeout(this.reconnectTimer);

            this.reconnectTimer = setTimeout(() => {
                this.connect();
            }, this.reconnectDelay);

            this.reconnectDelay = Math.min(this.reconnectDelay * 2, 15000);
        });

        this.ws.addEventListener("error", () => {
            this.ws.close();
        });
    }

    on(event, handler) {
        if (!this.handlers.has(event)) {
            this.handlers.set(event, []);
        }

        this.handlers.get(event).push(handler);
    }

    dispatch(event, data) {
        const handlers = this.handlers.get(event) || [];

        for (const handler of handlers) {
            handler(data);
        }
    }

    emit(event, data = null, callback = null) {
        if (typeof data === "function") {
            callback = data;
            data = null;
        }

        if (!this.connected || this.ws.readyState !== WebSocket.OPEN) {
            if (typeof callback === "function") {
                callback(event === "history" ? [] : { error: "Not connected." });
            }

            return;
        }

        let requestId = null;

        if (typeof callback === "function") {
            requestId = crypto.randomUUID();

            const timer = setTimeout(() => {
                this.callbacks.delete(requestId);

                if (event === "authenticate") {
                    this.ws.close();
                } else {
                    callback(event === "history" ? [] : { error: "Request timed out." });
                }
            }, 15000);

            this.callbacks.set(requestId, { callback, timer, event });
        }

        this.ws.send(JSON.stringify({ event, data, requestId }));
    }
}

const socket = new ChatSocket("wss://yapchat-backend.cohen-brown24.workers.dev/ws");

const $ = id => document.getElementById(id);

let me = null;
let contacts = [];
let selectedContact = "";
let peer = null;
let localStream = null;
let pendingCandidates = [];
let incomingCaller = null;
let callActive = false;
let callVersion = 0;
let toastTimer = null;
let historyVersion = 0;
let renderedMessages = new Set();

const rtcConfig = {
    iceServers: [
        { urls: "stun:stun.l.google.com:19302" },
        { urls: "stun:stun1.l.google.com:19302" }
    ]
};

function toast(message) {
    $("toast").textContent = message;
    $("toast").hidden = false;

    clearTimeout(toastTimer);

    toastTimer = setTimeout(() => {
        $("toast").hidden = true;
    }, 3500);
}

function showModal(id) {
    document.querySelectorAll(".modal").forEach(modal => {
        modal.hidden = true;
    });

    $(id).hidden = false;
    $("overlay").hidden = false;
}

function closeModals() {
    document.querySelectorAll(".modal").forEach(modal => {
        modal.hidden = true;
    });

    $("overlay").hidden = true;
}

function swapPage(pagename) {
    document.querySelectorAll("section").forEach(section => {
        section.hidden = section.id !== pagename;
    });

    if (pagename === "chatroom") {
        $("messages").scrollTop = $("messages").scrollHeight;
    }
}

function authenticate(username = "") {
    socket.emit("authenticate", { username, token: localStorage.getItem("yapchat_token") }, result => {
        if (result.error) {
            localStorage.removeItem("yapchat_token");
            showModal("login");
            toast(result.error);
            return;
        }

        me = result.user;

        localStorage.setItem("yapchat_token", result.token);

        $("accountname").textContent = me.username;
        $("accountid").value = me.id;
        $("connectionstatus").textContent = "connected";

        closeModals();
        updateContacts(result.contacts);
        renderRequests(result.requests);
        loadHistory();
    });
}

socket.on("connect", () => {
    $("connectionstatus").textContent = "connected";

    if (localStorage.getItem("yapchat_token")) {
        authenticate();
    } else {
        showModal("login");
    }
});

socket.on("disconnect", () => {
    $("connectionstatus").textContent = "disconnected";
    resetCall();
});

$("loginform").addEventListener("submit", event => {
    event.preventDefault();
    authenticate($("username").value.trim());
});

function createButton(text, action, className = "") {
    const button = document.createElement("button");

    button.textContent = text;
    button.className = className;
    button.onclick = action;

    return button;
}

function updateContacts(data) {
    contacts = data;

    const select = $("contactselect");
    const list = $("contactslist");

    select.replaceChildren();
    list.replaceChildren();

    const placeholder = document.createElement("option");

    placeholder.value = "";
    placeholder.textContent = "select a contact";

    select.appendChild(placeholder);

    for (const contact of contacts) {
        const option = document.createElement("option");

        option.value = contact.id;
        option.textContent = contact.username + (contact.online ? " · online" : " · offline");

        select.appendChild(option);

        const row = document.createElement("div");
        const dot = document.createElement("div");
        const info = document.createElement("div");
        const name = document.createElement("strong");
        const status = document.createElement("p");

        row.className = "contact";
        dot.className = contact.online ? "statusdot online" : "statusdot";
        info.className = "contactinfo";

        name.textContent = contact.username;
        status.textContent = contact.online ? "online" : "offline";

        info.append(name, status);
        row.append(dot, info);

        row.appendChild(createButton("message", () => {
            selectedContact = contact.id;
            select.value = contact.id;
            swapPage("chatroom");
            loadHistory();
        }));

        list.appendChild(row);
    }

    if (!contacts.some(contact => contact.id === selectedContact)) {
        selectedContact = contacts[0]?.id || "";
        loadHistory();
    }

    select.value = selectedContact;
}

function renderRequests(requests) {
    const list = $("requestslist");

    list.replaceChildren();

    for (const request of requests) {
        const row = document.createElement("div");
        const name = document.createElement("div");

        row.className = "contact";
        name.className = "contactinfo";
        name.textContent = request.username;

        row.appendChild(name);

        row.appendChild(createButton("accept", () => {
            socket.emit("contact-response", { target: request.id, accept: true });
        }, "accept"));

        row.appendChild(createButton("decline", () => {
            socket.emit("contact-response", { target: request.id, accept: false });
        }));

        list.appendChild(row);
    }
}

socket.on("contacts", updateContacts);
socket.on("requests", renderRequests);

$("contactselect").addEventListener("change", event => {
    selectedContact = event.target.value;
    loadHistory();
});

function promptNewContact() {
    showModal("newcontact");
    $("newcontactid").focus();
}

function closeNewContact() {
    closeModals();
}

function addContact() {
    const id = $("newcontactid").value.trim();

    if (!id) {
        return;
    }

    socket.emit("add-contact", id, result => {
        if (result.error) {
            toast(result.error);
            return;
        }

        $("newcontactid").value = "";
        closeModals();
        toast("contact request sent");
    });
}

async function copyId() {
    if (!me) {
        return;
    }

    try {
        await navigator.clipboard.writeText(me.id);
        toast("user ID copied");
    } catch {
        $("accountid").select();
        toast("select and copy your ID manually");
    }
}

function renderMessage(message) {
    if (renderedMessages.has(message.id)) {
        return;
    }

    renderedMessages.add(message.id);

    const holder = $("messages");
    const box = document.createElement("div");
    const metadata = document.createElement("span");
    const content = document.createElement("p");

    const own = message.from === me.id;
    const time = new Date(message.timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

    box.className = own ? "message own" : "message";
    metadata.className = "metadata";
    metadata.textContent = (own ? "you" : message.username) + " · " + time;
    content.textContent = message.text;

    box.append(metadata, content);
    holder.appendChild(box);
    holder.scrollTop = holder.scrollHeight;
}

function loadHistory() {
    const version = ++historyVersion;

    $("messages").replaceChildren();
    renderedMessages.clear();

    if (!selectedContact || !me) {
        return;
    }

    socket.emit("history", selectedContact, messages => {
        if (version !== historyVersion) {
            return;
        }

        for (const message of messages) {
            renderMessage(message);
        }
    });
}

function sendMessage() {
    const input = $("messageinput");
    const text = input.value.trim();

    if (!text || !selectedContact || !socket.connected || !me) {
        return;
    }

    socket.emit("send-message", { to: selectedContact, text }, result => {
        if (result.error) {
            toast(result.error);
            return;
        }

        if (input.value.trim() === text) {
            input.value = "";
        }
    });
}

$("messagebox").addEventListener("submit", event => {
    event.preventDefault();
    sendMessage();
});

socket.on("message", message => {
    if (!me) {
        return;
    }

    const own = message.from === me.id;
    const other = own ? message.to : message.from;

    if (other === selectedContact) {
        renderMessage(message);
    }

    if (!own) {
        notify("yapchat · " + message.username, "You received a new message.", "message-" + message.from);
    }
});

async function enableNotifications() {
    if (!("Notification" in window)) {
        toast("notifications are unavailable in this browser");
        return;
    }

    const permission = await Notification.requestPermission();

    $("notificationstatus").textContent = permission === "granted" ? "notifications enabled" : "notifications not enabled";

    if (permission === "granted") {
        notify("yapchat", "Notifications are now enabled.", "test");
    }
}

async function notify(title, body, tag) {
    if (!("Notification" in window) || Notification.permission !== "granted") {
        return;
    }

    try {
        if ("serviceWorker" in navigator) {
            const registration = await navigator.serviceWorker.getRegistration();

            if (registration?.active) {
                await registration.showNotification(title, { body, tag });
                return;
            }
        }

        const notification = new Notification(title, { body, tag });

        notification.onclick = () => {
            window.focus();
            notification.close();
        };
    } catch {
        toast(title + ": " + body);
    }
}

if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
}

async function prepareMedia() {
    const version = callVersion;

    if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Camera access requires HTTPS or localhost.");
    }

    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });

    if (version !== callVersion) {
        stream.getTracks().forEach(track => {
            track.stop();
        });

        throw new Error("Call cancelled.");
    }

    localStream = stream;
    $("localvideo").srcObject = stream;
}

function createPeer() {
    peer = new RTCPeerConnection(rtcConfig);

    for (const track of localStream.getTracks()) {
        peer.addTrack(track, localStream);
    }

    peer.ontrack = event => {
        $("remotevideo").srcObject = event.streams[0];
    };

    peer.onicecandidate = event => {
        if (event.candidate) {
            socket.emit("signal", { candidate: event.candidate.toJSON() });
        }
    };

    peer.onconnectionstatechange = () => {
        if (!peer) {
            return;
        }

        if (peer.connectionState === "connected") {
            $("callstatus").textContent = "connected";
        }

        if (peer.connectionState === "failed") {
            toast("call connection failed");
            hangUp();
        }
    };
}

async function startCall() {
    if (!selectedContact || callActive || !socket.connected) {
        return;
    }

    callActive = true;
    callVersion++;

    const version = callVersion;
    const target = selectedContact;

    showModal("callwindow");
    $("callstatus").textContent = "waiting for camera permission...";

    try {
        await prepareMedia();
        createPeer();

        $("callstatus").textContent = "calling...";

        socket.emit("call-user", target, result => {
            if (version !== callVersion) {
                return;
            }

            if (result.error) {
                toast(result.error);
                resetCall();
            }
        });
    } catch (error) {
        if (version === callVersion) {
            toast(error.message);
            resetCall();
        }
    }
}

socket.on("incoming-call", caller => {
    if (callActive) {
        socket.emit("end-call");
        return;
    }

    callActive = true;
    callVersion++;
    incomingCaller = caller;

    $("callername").textContent = caller.username + " is calling you";

    showModal("incomingcall");
    notify("Incoming video call", caller.username + " is calling you.", "incoming-call");
});

async function acceptCall() {
    if (!incomingCaller) {
        return;
    }

    const version = callVersion;

    showModal("callwindow");
    $("callstatus").textContent = "connecting...";

    try {
        await prepareMedia();
        createPeer();
        socket.emit("accept-call");
    } catch (error) {
        if (version === callVersion) {
            toast(error.message);
            hangUp();
        }
    }
}

socket.on("call-accepted", async () => {
    if (!peer) {
        return;
    }

    try {
        const offer = await peer.createOffer();

        await peer.setLocalDescription(offer);

        socket.emit("signal", { description: peer.localDescription.toJSON() });
        $("callstatus").textContent = "connecting...";
    } catch {
        hangUp();
    }
});

socket.on("signal", async data => {
    if (!peer) {
        return;
    }

    try {
        if (data.description) {
            await peer.setRemoteDescription(data.description);

            for (const candidate of pendingCandidates) {
                await peer.addIceCandidate(candidate);
            }

            pendingCandidates = [];

            if (data.description.type === "offer") {
                const answer = await peer.createAnswer();

                await peer.setLocalDescription(answer);

                socket.emit("signal", { description: peer.localDescription.toJSON() });
            }
        }

        if (data.candidate) {
            if (peer.remoteDescription) {
                await peer.addIceCandidate(data.candidate);
            } else {
                pendingCandidates.push(data.candidate);
            }
        }
    } catch {
        toast("unable to establish call");
        hangUp();
    }
});

function toggleMic() {
    const track = localStream?.getAudioTracks()[0];

    if (!track) {
        return;
    }

    track.enabled = !track.enabled;

    $("micbutton").textContent = track.enabled ? "mute mic" : "unmute mic";
}

function toggleCamera() {
    const track = localStream?.getVideoTracks()[0];

    if (!track) {
        return;
    }

    track.enabled = !track.enabled;

    $("cambutton").textContent = track.enabled ? "camera off" : "camera on";
}

function resetCall() {
    const wasActive = callActive;

    callVersion++;

    if (peer) {
        peer.onconnectionstatechange = null;
        peer.close();
        peer = null;
    }

    if (localStream) {
        for (const track of localStream.getTracks()) {
            track.stop();
        }

        localStream = null;
    }

    $("localvideo").srcObject = null;
    $("remotevideo").srcObject = null;
    $("micbutton").textContent = "mute mic";
    $("cambutton").textContent = "camera off";

    pendingCandidates = [];
    incomingCaller = null;
    callActive = false;

    if (wasActive) {
        closeModals();
    }
}

function hangUp() {
    socket.emit("end-call");
    resetCall();
}

socket.on("call-ended", () => {
    resetCall();
    toast("call ended");
});