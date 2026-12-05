import { Test, TestingModule } from '@nestjs/testing';
import { TomtomController } from './tomtom.controller.js';

describe('TomtomController', () => {
  let controller: TomtomController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [TomtomController],
    }).compile();

    controller = module.get<TomtomController>(TomtomController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
