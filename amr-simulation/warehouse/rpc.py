"""Synchronous MessagePack-RPC client for LSMART's local rpclib server."""
import socket
import msgpack


class Client:
    def __init__(self, port, host='127.0.0.1'):
        self.socket = socket.create_connection((host, port), timeout=10)
        self.unpacker = msgpack.Unpacker(raw=False)
        self.sequence = 0

    def call(self, method, *arguments):
        self.sequence += 1
        self.socket.sendall(msgpack.packb([0, self.sequence, method, arguments], use_bin_type=True))
        while True:
            for response in self.unpacker:
                if response[0] != 1 or response[1] != self.sequence:
                    raise RuntimeError('Unexpected RPC response')
                if response[2] is not None:
                    raise RuntimeError(f'{method}: {response[2]}')
                return response[3]
            data = self.socket.recv(65536)
            if not data:
                raise ConnectionError('LSMART closed the connection')
            self.unpacker.feed(data)

    def close(self):
        self.socket.close()

    def advance_ticks(self,count):
        if type(count) is not int or count<0:raise ValueError('Invalid native tick increment')
        self.call('warehouse_event_advance',count)

    def obtain_many(self,robots):return self.call('warehouse_event_actions',robots)
