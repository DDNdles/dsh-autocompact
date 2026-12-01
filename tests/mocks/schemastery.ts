const Schema = {
  object(shape: Record<string, any>) {
    return { type: 'object', shape };
  },
  string() {
    return {
      default(v: string) {
        return { type: 'string', default: v };
      },
    };
  },
};

export default Schema;
